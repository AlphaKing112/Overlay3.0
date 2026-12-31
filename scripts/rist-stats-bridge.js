/**
 * Stream Overlay 3.0 - Local RIST Stats Bridge & Transparent UDP Relay
 *
 * Lightweight, zero-dependency Node.js companion for OBS Studio RIST setups on a local PC/IP.
 * OBS Studio's Media Source (rist://...) does not expose incoming RIST bitrate or RTT via OBS WebSocket.
 *
 * How it works:
 *   Phone / Encoder (RIST Main or Simple Profile, including multi-link bonding & AES-PSK)
 *        │  UDP -> PC IP:1968 (your existing port-forward / LAN IP)
 *        ▼
 *   Local RIST Stats Bridge (this script — <0.1ms localhost hop, zero transcoding)
 *        │  UDP -> 127.0.0.1:1970
 *        ▼
 *   OBS Media Source: rist://@127.0.0.1:1970
 *
 *   Meanwhile, this bridge serves live RIST telemetry over HTTP at:
 *     http://127.0.0.1:4849/stats
 *   with CORS + Private Network Access headers so Overlay3.0 (both local and Vercel HTTPS)
 *   reads exact real-time bitrate (kbps), RTT (ms), link quality %, NACKs, and bonded link count!
 *
 * Usage:
 *   node scripts/rist-stats-bridge.js
 *   node scripts/rist-stats-bridge.js --listen-port 1968 --obs-host 127.0.0.1 --obs-port 1970 --stats-port 4849
 *   node scripts/rist-stats-bridge.js --simple   (also relays RTCP on listenPort+1 -> obsPort+1)
 *
 * Optional cloud push (for remote dashboards even when OBS Browser Source is closed):
 *   node scripts/rist-stats-bridge.js --push-url https://your-overlay.vercel.app/api/rist-stats --push-key YOUR_OVERLAY_KEY
 */

const dgram = require('dgram');
const http = require('http');
const os = require('os');

// ===== CLI & ENV CONFIGURATION =====
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      out[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[arg.slice(2)] = argv[++i];
    } else {
      out[arg.slice(2)] = 'true';
    }
  }
  return out;
}

const cli = parseArgs(process.argv.slice(2));
const LISTEN_HOST = cli['listen-host'] || process.env.RIST_LISTEN_HOST || '0.0.0.0';
const LISTEN_PORT = parseInt(cli['listen-port'] || process.env.RIST_LISTEN_PORT || '1968', 10) || 1968;
const OBS_HOST = cli['obs-host'] || process.env.RIST_OBS_HOST || '127.0.0.1';
const OBS_PORT = parseInt(cli['obs-port'] || process.env.RIST_OBS_PORT || '1970', 10) || 1970;
const STATS_HOST = cli['stats-host'] || process.env.RIST_STATS_HOST || '127.0.0.1';
const STATS_PORT = parseInt(cli['stats-port'] || process.env.RIST_STATS_PORT || '4849', 10) || 4849;
const SIMPLE_PROFILE = cli['simple'] === 'true' || process.env.RIST_SIMPLE_PROFILE === 'true';
const PUSH_URL = (cli['push-url'] || process.env.RIST_PUSH_URL || '').trim();
const PUSH_KEY = (cli['push-key'] || process.env.RIST_PUSH_KEY || '').trim();

if (LISTEN_PORT === OBS_PORT && (OBS_HOST === '127.0.0.1' || OBS_HOST === 'localhost' || OBS_HOST === LISTEN_HOST)) {
  console.error(`❌ listen-port (${LISTEN_PORT}) and obs-port (${OBS_PORT}) cannot be identical on the same host.`);
  console.error(`   Example: keep phone sending to ${LISTEN_PORT}, and set OBS Media Source to rist://@127.0.0.1:${LISTEN_PORT + 2}`);
  process.exit(1);
}

// ===== RIST / GRE / RTCP CONSTANTS =====
const GRE_PROTO_IPV4 = 0x0800;
const GRE_PROTO_KEEPALIVE = 0x88b5;
const GRE_PROTO_REDUCED = 0x88b6;
const GRE_PROTO_VSF = 0xcce0;
const VSF_TYPE_RIST = 0x0000;
const VSF_SUBTYPE_REDUCED = 0x0000;
const VSF_SUBTYPE_KEEPALIVE = 0x8000;

const RTCP_PT_SR = 200;
const RTCP_PT_RR = 201;
const RTCP_PT_SDES = 202;
const RTCP_PT_APP = 204;
const RTCP_PT_RTPFB = 205;

// ===== SLIDING WINDOW METRICS (100ms buckets over 3 seconds) =====
const BUCKET_MS = 100;
const NUM_BUCKETS = 30;
const buckets = Array.from({ length: NUM_BUCKETS }, () => ({
  slot: -1,
  mediaBytes: 0,
  mediaPackets: 0,
  nackCount: 0,
}));

function getBucket(nowMs) {
  const slot = Math.floor(nowMs / BUCKET_MS);
  const idx = slot % NUM_BUCKETS;
  const b = buckets[idx];
  if (b.slot !== slot) {
    b.slot = slot;
    b.mediaBytes = 0;
    b.mediaPackets = 0;
    b.nackCount = 0;
  }
  return b;
}

// Live stream state
const metrics = {
  lastMediaRxAt: 0,
  lastAnyRxAt: 0,
  totalMediaBytes: 0,
  totalMediaPackets: 0,
  totalNacks: 0,
  detectedProfile: SIMPLE_PROFILE ? 'simple' : 'main',
  encrypted: false,
  cname: '',
  rttMs: null,
  lastRttAt: 0,
  rttSmoothedMs: null,
};

// Track OBS -> Phone Echo Requests so Phone -> OBS Echo Responses yield exact full-path RTT!
// Key: `${peerKey}:${ntpHi}:${ntpLo}` -> timestampMs
const pendingEchoes = new Map();

// Per-remote-peer UDP relay sockets (preserves independent links for RIST multi-link bonding!)
// Key: `${address}:${port}` -> { address, port, upstreamSocket, lastRxAt, lastMediaAt, mediaBytes }
const peers = new Map();

// Optional Simple-Profile RTCP peers
const rtcpPeers = new Map();

// ===== RIST / GRE / RTCP PACKET INSPECTOR (READ-ONLY, ZERO MUTATION) =====
function inspectGreFrame(buf) {
  if (buf.length < 4) return null;
  const flags1 = buf[0];
  const flags2 = buf[1];
  const protoType = buf.readUInt16BE(2);

  // Quick sanity check that this looks like a RIST GRE header
  if (
    protoType !== GRE_PROTO_REDUCED &&
    protoType !== GRE_PROTO_KEEPALIVE &&
    protoType !== GRE_PROTO_VSF &&
    protoType !== GRE_PROTO_IPV4
  ) {
    return null;
  }

  const hasChecksum = (flags1 & 0x80) !== 0;
  const hasKey = (flags1 & 0x20) !== 0;
  const hasSeq = (flags1 & 0x10) !== 0;

  let offset = 4;
  if (hasChecksum) offset += 4;
  if (hasKey) offset += 4;
  if (hasSeq) offset += 4;
  if (offset > buf.length) return null;

  if (hasKey) {
    // AES-CTR PSK encrypted RIST Main Profile: cannot decrypt payload,
    // but packet type & payload byte lengths still give exact real-time bitrate & active links!
    return {
      isGre: true,
      encrypted: true,
      isKeepalive: protoType === GRE_PROTO_KEEPALIVE,
      payloadLen: buf.length - offset,
      payload: null,
      dstPort: 0,
    };
  }

  if (protoType === GRE_PROTO_KEEPALIVE) {
    return { isGre: true, encrypted: false, isKeepalive: true, payloadLen: 0, payload: null, dstPort: 0 };
  }

  if (protoType === GRE_PROTO_REDUCED) {
    if (offset + 4 > buf.length) return null;
    const dstPort = buf.readUInt16BE(offset + 2);
    return {
      isGre: true,
      encrypted: false,
      isKeepalive: false,
      dstPort,
      payload: buf.subarray(offset + 4),
      payloadLen: buf.length - (offset + 4),
    };
  }

  if (protoType === GRE_PROTO_VSF) {
    if (offset + 4 > buf.length) return null;
    const vsfType = buf.readUInt16BE(offset);
    const vsfSubtype = buf.readUInt16BE(offset + 2);
    if (vsfType !== VSF_TYPE_RIST) return null;
    if (vsfSubtype === VSF_SUBTYPE_KEEPALIVE) {
      return { isGre: true, encrypted: false, isKeepalive: true, payloadLen: 0, payload: null, dstPort: 0 };
    }
    if (vsfSubtype === VSF_SUBTYPE_REDUCED && offset + 8 <= buf.length) {
      const dstPort = buf.readUInt16BE(offset + 6);
      return {
        isGre: true,
        encrypted: false,
        isKeepalive: false,
        dstPort,
        payload: buf.subarray(offset + 8),
        payloadLen: buf.length - (offset + 8),
      };
    }
    return null;
  }

  if (protoType === GRE_PROTO_IPV4) {
    if (offset + 28 > buf.length) return null;
    const ihl = (buf[offset] & 0x0f) * 4;
    if (ihl < 20 || offset + ihl + 8 > buf.length) return null;
    const dstPort = buf.readUInt16BE(offset + ihl + 2);
    const udpOff = offset + ihl + 8;
    return {
      isGre: true,
      encrypted: false,
      isKeepalive: false,
      dstPort,
      payload: buf.subarray(udpOff),
      payloadLen: buf.length - udpOff,
    };
  }

  return null;
}

function isRtcpPayload(payload) {
  if (!payload || payload.length < 8) return false;
  const ver = (payload[0] >> 6) & 0x03;
  if (ver !== 2) return false;
  const pt = payload[1];
  return pt >= 200 && pt <= 207;
}

function inspectRtcpCompound(payload, peer, peerKey, direction, nowMs) {
  // direction: 'from_sender' (Phone -> OBS) | 'from_obs' (OBS -> Phone)
  if (peer) {
    if (direction === 'from_sender') peer.receivedRtcp = (peer.receivedRtcp || 0) + 1;
    else peer.sentRtcp = (peer.sentRtcp || 0) + 1;
  }
  let off = 0;
  let nacksInPacket = 0;

  while (off + 4 <= payload.length) {
    const first = payload[off];
    const ver = (first >> 6) & 0x03;
    if (ver !== 2) break;
    const subtype = first & 0x1f;
    const pt = payload[off + 1];
    const lenWords = payload.readUInt16BE(off + 2);
    const pktBytes = (lenWords + 1) * 4;
    if (pktBytes < 4 || off + pktBytes > payload.length) break;

    // 1. SDES (PT=202): extract CNAME from sender
    if (pt === RTCP_PT_SDES && direction === 'from_sender' && pktBytes >= 12) {
      let itemOff = off + 8;
      const end = off + pktBytes;
      while (itemOff + 2 <= end) {
        const itemType = payload[itemOff];
        if (itemType === 0) break;
        const itemLen = payload[itemOff + 1];
        if (itemOff + 2 + itemLen > end) break;
        if (itemType === 1 && itemLen > 0) {
          const parsedCname = payload.subarray(itemOff + 2, itemOff + 2 + itemLen).toString('utf8').trim();
          if (parsedCname && /^[\x20-\x7E]+$/.test(parsedCname)) {
            metrics.cname = parsedCname.slice(0, 100);
          }
          break;
        }
        itemOff += 2 + itemLen;
      }
    }

    // 2. TR-06-2 Echo Request / Echo Response (PT=204, "RIST")
    // Because this bridge runs on the OBS PC, OBS->Phone Echo Request followed by Phone->OBS Echo Response
    // measures the EXACT full round-trip latency between the OBS PC and the phone!
    if (pt === RTCP_PT_APP && pktBytes >= 20) {
      const isRistTag =
        payload[off + 8] === 0x52 && // 'R'
        payload[off + 9] === 0x49 && // 'I'
        payload[off + 10] === 0x53 && // 'S'
        payload[off + 11] === 0x54;   // 'T'

      if (isRistTag) {
        if (subtype === 2 && direction === 'from_obs') {
          const ntpHi = payload.readUInt32BE(off + 12);
          const ntpLo = payload.readUInt32BE(off + 16);
          const key = `${peerKey}:${ntpHi}:${ntpLo}`;
          pendingEchoes.set(key, nowMs);
          if (pendingEchoes.size > 128) {
            const cutoff = nowMs - 15000;
            for (const [k, ts] of pendingEchoes.entries()) {
              if (ts < cutoff) pendingEchoes.delete(k);
            }
          }
        } else if (subtype === 3 && direction === 'from_sender') {
          const ntpHi = payload.readUInt32BE(off + 12);
          const ntpLo = payload.readUInt32BE(off + 16);
          const key = `${peerKey}:${ntpHi}:${ntpLo}`;
          const sentAt = pendingEchoes.get(key);
          if (sentAt !== undefined) {
            pendingEchoes.delete(key);
            const sampleRtt = Math.max(1, nowMs - sentAt);
            if (sampleRtt < 15000) {
              metrics.rttSmoothedMs =
                metrics.rttSmoothedMs === null
                  ? sampleRtt
                  : metrics.rttSmoothedMs * 0.65 + sampleRtt * 0.35;
              metrics.rttMs = Math.round(metrics.rttSmoothedMs);
              metrics.lastRttAt = nowMs;
              if (peer) {
                peer.rttMs = sampleRtt;
                peer.avgRttMs =
                  peer.avgRttMs === null || peer.avgRttMs === undefined
                    ? sampleRtt
                    : peer.avgRttMs * 0.7 + sampleRtt * 0.3;
                peer.lastRttAt = nowMs;
              }
            }
          }
        } else if (subtype === 0 && direction === 'from_obs') {
          // RIST Range NACK (OBS requesting missing packets from sender)
          let fci = off + 12;
          const end = off + pktBytes;
          while (fci + 4 <= end) {
            const extra = payload.readUInt16BE(fci + 2);
            nacksInPacket += 1 + Math.min(extra, 64);
            fci += 4;
          }
        }
      }
    }

    // 3. RFC 4585 Bitmask NACK (PT=205, FMT=1) from OBS
    if (pt === RTCP_PT_RTPFB && subtype === 1 && direction === 'from_obs' && pktBytes >= 16) {
      let fci = off + 12;
      const end = off + pktBytes;
      while (fci + 4 <= end) {
        let blp = payload.readUInt16BE(fci + 2);
        nacksInPacket += 1;
        while (blp) {
          nacksInPacket += blp & 1;
          blp >>>= 1;
        }
        fci += 4;
      }
    }

    off += pktBytes;
  }

  if (nacksInPacket > 0) {
    metrics.totalNacks += nacksInPacket;
    getBucket(nowMs).nackCount += nacksInPacket;
  }
}

function getPeerBucket(peer, nowMs) {
  const slot = Math.floor(nowMs / BUCKET_MS);
  const idx = slot % NUM_BUCKETS;
  const b = peer.buckets[idx];
  if (b.slot !== slot) {
    b.slot = slot;
    b.mediaBytes = 0;
    b.mediaPackets = 0;
  }
  return b;
}

function recordMediaForPeer(peer, byteCount, nowMs) {
  const b = getBucket(nowMs);
  b.mediaBytes += byteCount;
  b.mediaPackets += 1;
  metrics.lastAnyRxAt = nowMs;
  metrics.lastMediaRxAt = nowMs;
  metrics.totalMediaBytes += byteCount;
  metrics.totalMediaPackets += 1;
  if (peer) {
    const pb = getPeerBucket(peer, nowMs);
    pb.mediaBytes += byteCount;
    pb.mediaPackets += 1;
    peer.lastRxAt = nowMs;
    peer.lastMediaAt = nowMs;
    peer.mediaBytes += byteCount;
    peer.receivedData = (peer.receivedData || 0) + 1;
  }
}

function recordPacket(buf, peer, peerKey, direction, nowMs) {
  const gre = inspectGreFrame(buf);

  if (gre) {
    metrics.detectedProfile = 'main';
    metrics.encrypted = gre.encrypted;

    if (gre.isKeepalive) {
      if (direction === 'from_sender') {
        metrics.lastAnyRxAt = nowMs;
        peer.lastRxAt = nowMs;
      }
      return;
    }

    if (gre.encrypted) {
      // Encrypted Main Profile: keepalive already excluded above; packets > 80 bytes are RTP media (MPEG-TS is typically 188*N + 12 bytes)
      if (direction === 'from_sender') {
        metrics.lastAnyRxAt = nowMs;
        peer.lastRxAt = nowMs;
        if (gre.payloadLen > 80) {
          recordMediaForPeer(peer, gre.payloadLen, nowMs);
        }
      }
      return;
    }

    const inner = gre.payload;
    if (!inner || inner.length === 0) return;

    const isRtcp = (gre.dstPort & 1) === 1 || isRtcpPayload(inner);
    if (isRtcp) {
      if (direction === 'from_sender') {
        metrics.lastAnyRxAt = nowMs;
        peer.lastRxAt = nowMs;
      }
      inspectRtcpCompound(inner, peer, peerKey, direction, nowMs);
      return;
    }

    // RTP Media packet inside GRE
    if (direction === 'from_sender') {
      const rtpPayloadBytes = Math.max(0, inner.length - 12);
      recordMediaForPeer(peer, rtpPayloadBytes, nowMs);
    }
    return;
  }

  // Non-GRE packet (RIST Simple Profile RTP or RTCP)
  if (isRtcpPayload(buf)) {
    metrics.detectedProfile = 'simple';
    if (direction === 'from_sender') {
      metrics.lastAnyRxAt = nowMs;
      peer.lastRxAt = nowMs;
    }
    inspectRtcpCompound(buf, peer, peerKey, direction, nowMs);
    return;
  }

  // Plain RTP (version 2, typically PT=33 MPEG-TS)
  if (direction === 'from_sender' && buf.length >= 12 && ((buf[0] >> 6) & 0x03) === 2) {
    metrics.detectedProfile = 'simple';
    const rtpPayloadBytes = Math.max(0, buf.length - 12);
    recordMediaForPeer(peer, rtpPayloadBytes, nowMs);
  }
}

// ===== COMPUTE CURRENT STATS SNAPSHOT =====
function computeStatsSnapshot(nowMs = Date.now()) {
  const currentSlot = Math.floor(nowMs / BUCKET_MS);

  // Sum last 2.0s (20 buckets) for smooth bitrate, and last 1.0s (10 buckets) for instant bitrate
  let bytes2s = 0;
  let pkts2s = 0;
  let nacks2s = 0;
  let bytes1s = 0;

  for (const b of buckets) {
    if (b.slot < 0) continue;
    const ageSlots = currentSlot - b.slot;
    // Exclude the partially-filled current 100ms slot to prevent artificial jitter
    if (ageSlots >= 1 && ageSlots <= 20) {
      bytes2s += b.mediaBytes;
      pkts2s += b.mediaPackets;
      nacks2s += b.nackCount;
      if (ageSlots <= 10) {
        bytes1s += b.mediaBytes;
      }
    }
  }

  const silentMs = metrics.lastMediaRxAt > 0 ? nowMs - metrics.lastMediaRxAt : Infinity;
  const isConnected = silentMs <= 3500;

  const smoothKbps = isConnected ? Math.round((bytes2s * 8) / 2.0 / 1000) : 0;
  const instantKbps = isConnected ? Math.round((bytes1s * 8) / 1.0 / 1000) : 0;
  const packetsPerSec = isConnected ? Math.round(pkts2s / 2.0) : 0;
  const nacksPerSec = isConnected ? Number((nacks2s / 2.0).toFixed(1)) : 0;

  const quality = isConnected && pkts2s > 0
    ? Math.max(0, Math.min(100, Math.round((pkts2s / (pkts2s + nacks2s)) * 100)))
    : isConnected
      ? 100
      : 0;

  const rttFresh = isConnected && metrics.rttMs !== null && nowMs - metrics.lastRttAt <= 12000;
  const rttMs = rttFresh ? metrics.rttMs : undefined;

  let activeLinks = 0;
  const activePeerList = [];
  const noalbsPeers = [];
  let weightedRttSum = 0;
  let weightedBitrateSum = 0;

  for (const [key, peer] of peers.entries()) {
    let pBytes2s = 0;
    let pBytes1s = 0;
    for (const pb of peer.buckets) {
      if (pb.slot < 0) continue;
      const age = currentSlot - pb.slot;
      if (age >= 1 && age <= 20) {
        pBytes2s += pb.mediaBytes;
        if (age <= 10) pBytes1s += pb.mediaBytes;
      }
    }
    const isPeerAlive = nowMs - peer.lastMediaAt <= 5000;
    const pBitrateBps = isPeerAlive ? Math.round((pBytes2s * 8) / 2.0) : 0;
    const pInstantBps = isPeerAlive ? Math.round((pBytes1s * 8) / 1.0) : 0;
    const pRttFresh = isPeerAlive && peer.rttMs !== null && peer.rttMs !== undefined && nowMs - (peer.lastRttAt || 0) <= 12000;
    const pRtt = pRttFresh ? peer.rttMs : (rttMs !== undefined ? rttMs : 0);
    const pAvgRtt = pRttFresh && peer.avgRttMs !== null && peer.avgRttMs !== undefined ? Number(peer.avgRttMs.toFixed(2)) : pRtt;

    if (isPeerAlive) {
      activeLinks++;
      activePeerList.push({
        id: key,
        bitrateKbps: Math.round(pBitrateBps / 1000),
        ...(pRttFresh ? { rttMs: Math.round(pRtt) } : {}),
        lastSeenMsAgo: nowMs - peer.lastMediaAt,
      });
      if (pRttFresh && pBitrateBps > 0) {
        weightedRttSum += pRtt * pBitrateBps;
        weightedBitrateSum += pBitrateBps;
      }
    }

    noalbsPeers.push({
      id: peer.peerId,
      cname: metrics.cname || 'RIST',
      dead: isPeerAlive ? 0 : 1,
      stats: {
        received_data: peer.receivedData || 0,
        received_rtcp: peer.receivedRtcp || 0,
        sent_rtcp: peer.sentRtcp || 0,
        rtt: pRtt,
        avg_rtt: pAvgRtt,
        bitrate: pBitrateBps,
        avg_bitrate: pInstantBps || pBitrateBps,
      },
    });
  }

  // Traffic-weighted multipath RTT matching NOALBS v2 multipath_metrics()
  const multipathRttMs = weightedBitrateSum > 0
    ? Math.round(weightedRttSum / weightedBitrateSum)
    : rttMs;
  const isLive = isConnected && smoothKbps > 0;
  const flowBitrateBps = smoothKbps * 1000;

  return {
    schema_version: 5,
    protocol: 'rist',
    connected: isLive,
    bitrateKbps: smoothKbps,
    instantBitrateKbps: instantKbps,
    ...(multipathRttMs !== undefined ? { rttMs: multipathRttMs } : {}),
    quality,
    activeLinks,
    packetsPerSec,
    nacksPerSec,
    cname: metrics.cname || 'RIST',
    streamName: metrics.cname || 'RIST',
    profile: metrics.detectedProfile,
    encrypted: metrics.encrypted,
    listenPort: LISTEN_PORT,
    obsTarget: `${OBS_HOST}:${OBS_PORT}`,
    peers: activePeerList,
    updatedAt: nowMs,
    // Official NOALBS v2 RIST schema (`"type": "Rist", "multipath": true` compatible!)
    'receiver-stats': isLive
      ? {
          flowinstant: {
            flow_id: 1,
            dead: 0,
            stats: {
              quality,
              received: pkts2s,
              retries: nacks2s,
              bitrate: flowBitrateBps,
              bitrate_payload: flowBitrateBps,
            },
            peers: noalbsPeers,
          },
        }
      : null,
    // Also include SLS/Belabox-compatible sessions array for universal tool compatibility
    sessions: isLive
      ? [
          {
            pub_id: metrics.cname || 'rist',
            cname: metrics.cname || 'rist',
            bitrate: flowBitrateBps,
            ...(multipathRttMs !== undefined ? { rtt: multipathRttMs } : {}),
            quality,
            activeLinks,
          },
        ]
      : [],
  };
}

let nextPeerNumericId = 1;

// ===== UDP TRANSPARENT RELAY (MAIN + OPTIONAL SIMPLE RTCP) =====
function createUdpRelay(listenPort, obsPort, peerMap, inspectTraffic) {
  const server = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  server.on('error', (err) => {
    console.error(`❌ [RIST Relay :${listenPort}] Socket error:`, err.message);
  });

  server.on('message', (msg, rinfo) => {
    const nowMs = Date.now();
    const peerKey = `${rinfo.address}:${rinfo.port}`;
    let peer = peerMap.get(peerKey);

    if (!peer) {
      const upstream = dgram.createSocket('udp4');
      peer = {
        peerId: nextPeerNumericId++,
        address: rinfo.address,
        port: rinfo.port,
        upstream,
        lastRxAt: nowMs,
        lastMediaAt: 0,
        mediaBytes: 0,
        receivedData: 0,
        receivedRtcp: 0,
        sentRtcp: 0,
        rttMs: null,
        avgRttMs: null,
        lastRttAt: 0,
        buckets: Array.from({ length: NUM_BUCKETS }, () => ({
          slot: -1,
          mediaBytes: 0,
          mediaPackets: 0,
        })),
      };
      peerMap.set(peerKey, peer);

      upstream.on('error', () => {});
      upstream.on('message', (obsReply) => {
        const replyNow = Date.now();
        if (inspectTraffic) {
          recordPacket(obsReply, peer, peerKey, 'from_obs', replyNow);
        }
        server.send(obsReply, peer.port, peer.address, () => {});
      });

      console.log(`🔗 [RIST Bridge] New RIST peer link connected: ${peerKey} -> OBS ${OBS_HOST}:${obsPort}`);
    }

    if (inspectTraffic) {
      recordPacket(msg, peer, peerKey, 'from_sender', nowMs);
    }

    peer.upstream.send(msg, obsPort, OBS_HOST, () => {});
  });

  server.bind(listenPort, LISTEN_HOST);
  return server;
}

const mainRelay = createUdpRelay(LISTEN_PORT, OBS_PORT, peers, true);
let rtcpRelay = null;
if (SIMPLE_PROFILE) {
  rtcpRelay = createUdpRelay(LISTEN_PORT + 1, OBS_PORT + 1, rtcpPeers, true);
}

// Clean up stale peer relay sockets every 10s
setInterval(() => {
  const nowMs = Date.now();
  for (const map of [peers, rtcpPeers]) {
    for (const [key, peer] of map.entries()) {
      if (nowMs - peer.lastRxAt > 30000) {
        try { peer.upstream.close(); } catch {}
        map.delete(key);
        console.log(`🔌 [RIST Bridge] Closed idle peer link: ${key}`);
      }
    }
  }
}, 10000);

// ===== PRIVATE/LAN PROXY HELPER (Strictly local/LAN targets only) =====
function isPrivateLanTarget(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
      return true;
    }
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return false;
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    return (
      a === 10 ||
      a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  } catch {
    return false;
  }
}

// ===== LOCAL HTTP STATS SERVER =====
const httpServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/', `http://${STATS_HOST}:${STATS_PORT}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/health' || pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'Stream Overlay Local RIST Stats Bridge',
        listenPort: LISTEN_PORT,
        obsTarget: `${OBS_HOST}:${OBS_PORT}`,
        statsUrl: `http://${STATS_HOST}:${STATS_PORT}/stats`,
        simpleProfile: SIMPLE_PROFILE,
      })
    );
    return;
  }

  if (pathname === '/' || pathname === '/stats' || pathname === '/api/stats') {
    const snapshot = computeStatsSnapshot();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(snapshot));
    return;
  }

  // Loopback proxy strictly for private/LAN RIST stats endpoints (bypasses HTTPS Mixed Content for 192.168.x.x)
  if (pathname === '/proxy') {
    const target = parsedUrl.searchParams.get('url') || '';
    if (!target || !isPrivateLanTarget(target)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Only local/LAN HTTP stats URLs are allowed on /proxy' }));
      return;
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const upstreamRes = await fetch(target, {
        headers: { Accept: 'application/json, text/plain, */*' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      const text = await upstreamRes.text();
      const contentType = upstreamRes.headers.get('content-type') || 'text/plain; charset=utf-8';
      res.writeHead(upstreamRes.status, { 'Content-Type': contentType });
      res.end(text);
    } catch (err) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err?.message || 'LAN stats endpoint unreachable' }));
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found', endpoints: ['/stats', '/health', '/proxy'] }));
});

httpServer.listen(STATS_PORT, STATS_HOST, () => {
  const lanIps = Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);

  console.log('===============================================================');
  console.log('📡 Stream Overlay 3.0 - Local RIST Stats Bridge is ONLINE!');
  console.log('---------------------------------------------------------------');
  console.log(`📥 RIST Listen Port : udp://${LISTEN_HOST}:${LISTEN_PORT}${SIMPLE_PROFILE ? ` (+ RTCP :${LISTEN_PORT + 1})` : ''}`);
  if (lanIps.length > 0) {
    console.log(`🏠 Local PC IP(s)   : ${lanIps.map((ip) => `${ip}:${LISTEN_PORT}`).join(', ')}`);
  }
  console.log(`🎬 OBS Media Source : rist://@${OBS_HOST}:${OBS_PORT}`);
  console.log(`📊 Local Stats URL  : http://${STATS_HOST}:${STATS_PORT}/stats`);
  if (PUSH_URL) {
    console.log(`☁️  Cloud Push URL   : ${PUSH_URL}`);
  }
  console.log('---------------------------------------------------------------');
  console.log('💡 In OBS Studio, set your RIST Media Source Input to:');
  console.log(`   rist://@${OBS_HOST}:${OBS_PORT}`);
  console.log('💡 In Overlay3.0 Settings -> API Keys -> RIST Stats URL, paste:');
  console.log(`   http://${STATS_HOST}:${STATS_PORT}/stats`);
  console.log('===============================================================');
});

// Periodic status line when live
let lastLoggedLive = false;
setInterval(() => {
  const snap = computeStatsSnapshot();
  if (snap.connected) {
    lastLoggedLive = true;
    const rttPart = snap.rttMs !== undefined ? ` | RTT: ${snap.rttMs} ms` : snap.encrypted ? ' | Encrypted (PSK)' : '';
    const linkPart = snap.activeLinks > 1 ? ` | ${snap.activeLinks} bonded links` : '';
    console.log(
      `🟢 [RIST LIVE] ${snap.bitrateKbps.toLocaleString()} kbps${rttPart} | Quality: ${snap.quality}% | NACKs/s: ${snap.nacksPerSec}${linkPart}`
    );
  } else if (lastLoggedLive) {
    lastLoggedLive = false;
    console.log('⚪ [RIST STANDBY] Stream went offline (0 kbps). Waiting for RIST packets...');
  }
}, 5000);

// Optional direct cloud push if --push-url is provided
if (PUSH_URL) {
  let lastPushConnected = false;
  setInterval(async () => {
    const snap = computeStatsSnapshot();
    if (!snap.connected && !lastPushConnected) return;
    lastPushConnected = snap.connected;
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (PUSH_KEY) headers['X-Overlay-Key'] = PUSH_KEY;
      await fetch(PUSH_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connected: snap.connected,
          bitrateKbps: snap.bitrateKbps,
          rttMs: snap.rttMs,
          quality: snap.quality,
          activeLinks: snap.activeLinks,
          nacksPerSec: snap.nacksPerSec,
          packetsPerSec: snap.packetsPerSec,
          streamName: snap.streamName,
          profile: snap.profile,
          encrypted: snap.encrypted,
          source: 'rist-bridge-push',
        }),
      });
    } catch {}
  }, 3000);
}

process.on('SIGINT', () => {
  console.log('\n🛑 Shutting down Local RIST Stats Bridge...');
  try { mainRelay.close(); } catch {}
  try { if (rtcpRelay) rtcpRelay.close(); } catch {}
  try { httpServer.close(); } catch {}
  for (const map of [peers, rtcpPeers]) {
    for (const peer of map.values()) {
      try { peer.upstream.close(); } catch {}
    }
  }
  process.exit(0);
});

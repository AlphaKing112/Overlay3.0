import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { verifyAdminOrOverlayAuth } from '@/lib/api-auth';
import { OverlayLogger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export interface CloudRistTelemetry {
  protocol: 'rist';
  connected: boolean;
  bitrateKbps: number;
  rttMs?: number;
  quality?: number;
  activeLinks?: number;
  nacksPerSec?: number;
  packetsPerSec?: number;
  streamName?: string;
  profile?: string;
  encrypted?: boolean;
  source?: string;
  updatedAt: number;
}

const RIST_KV_KEY = 'rist_telemetry';
const RIST_STALE_MS = 10000; // 10s without an update means offline (fast BRB switch on dead zone)
const RIST_KV_WRITE_THROTTLE_MS = 2500;

declare global {
  var __cachedRistTelemetry: CloudRistTelemetry | undefined;
  var __cachedRistTelemetryTime: number | undefined;
  var __lastKvRistWriteTime: number | undefined;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const role = await verifyAdminOrOverlayAuth(req);
  if (!role) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const now = Date.now();
  let data: CloudRistTelemetry | null = null;

  if (globalThis.__cachedRistTelemetry && now - (globalThis.__cachedRistTelemetryTime || 0) < 1500) {
    data = globalThis.__cachedRistTelemetry;
  } else {
    try {
      const kvData = await kv.get<CloudRistTelemetry>(RIST_KV_KEY);
      if (kvData && typeof kvData === 'object') {
        data = kvData;
        globalThis.__cachedRistTelemetry = kvData;
        globalThis.__cachedRistTelemetryTime = now;
      }
    } catch (err) {
      OverlayLogger.warn('KV read failed in rist-stats GET:', err);
      if (globalThis.__cachedRistTelemetry) {
        data = globalThis.__cachedRistTelemetry;
      }
    }
  }

  const isFresh = Boolean(data && typeof data.updatedAt === 'number' && now - data.updatedAt <= RIST_STALE_MS);

  if (!data || !isFresh) {
    return NextResponse.json(
      {
        protocol: 'rist',
        connected: false,
        bitrateKbps: 0,
        stale: true,
        updatedAt: data?.updatedAt || 0,
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          Pragma: 'no-cache',
        },
      }
    );
  }

  return NextResponse.json(
    {
      ...data,
      stale: false,
    },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        Pragma: 'no-cache',
      },
    }
  );
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const role = await verifyAdminOrOverlayAuth(req);
    if (!role) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ success: false, error: 'Invalid JSON payload' }, { status: 400 });
    }

    // Dry-run connection test from IRLStudio app without mutating live telemetry
    if (body.test === true) {
      return NextResponse.json({
        success: true,
        test: true,
        message: 'Connected to Overlay 3.0 RIST Telemetry!',
        timestamp: Date.now(),
      });
    }

    const now = Date.now();
    const rawBitrate = Number(body.bitrateKbps ?? body.bitrate ?? 0);
    const bitrateKbps = Number.isFinite(rawBitrate) ? Math.max(0, Math.round(rawBitrate)) : 0;
    const rawRtt = body.rttMs ?? body.rtt;
    const rttMs =
      rawRtt !== null && rawRtt !== undefined && Number.isFinite(Number(rawRtt))
        ? Math.max(0, Math.round(Number(rawRtt)))
        : undefined;
    const rawQuality = body.quality;
    const quality =
      rawQuality !== null && rawQuality !== undefined && Number.isFinite(Number(rawQuality))
        ? Math.max(0, Math.min(100, Math.round(Number(rawQuality))))
        : undefined;
    const rawLinks = body.activeLinks;
    const activeLinks =
      rawLinks !== null && rawLinks !== undefined && Number.isFinite(Number(rawLinks))
        ? Math.max(0, Math.round(Number(rawLinks)))
        : undefined;
    const rawNacks = body.nacksPerSec;
    const nacksPerSec =
      rawNacks !== null && rawNacks !== undefined && Number.isFinite(Number(rawNacks))
        ? Math.max(0, Number(rawNacks))
        : undefined;
    const rawPps = body.packetsPerSec;
    const packetsPerSec =
      rawPps !== null && rawPps !== undefined && Number.isFinite(Number(rawPps))
        ? Math.max(0, Math.round(Number(rawPps)))
        : undefined;

    const connected = typeof body.connected === 'boolean' ? body.connected : bitrateKbps > 0;
    const prev = globalThis.__cachedRistTelemetry;

    const payload: CloudRistTelemetry = {
      protocol: 'rist',
      connected,
      bitrateKbps,
      ...(rttMs !== undefined ? { rttMs } : {}),
      ...(quality !== undefined ? { quality } : {}),
      ...(activeLinks !== undefined ? { activeLinks } : {}),
      ...(nacksPerSec !== undefined ? { nacksPerSec } : {}),
      ...(packetsPerSec !== undefined ? { packetsPerSec } : {}),
      ...(typeof body.streamName === 'string' && body.streamName.trim()
        ? { streamName: body.streamName.trim().slice(0, 120) }
        : typeof body.cname === 'string' && body.cname.trim()
          ? { streamName: body.cname.trim().slice(0, 120) }
          : {}),
      ...(typeof body.profile === 'string' ? { profile: body.profile.slice(0, 32) } : {}),
      ...(typeof body.encrypted === 'boolean' ? { encrypted: body.encrypted } : {}),
      ...(typeof body.source === 'string' ? { source: body.source.slice(0, 64) } : {}),
      updatedAt: now,
    };

    const stateChanged =
      !prev ||
      prev.connected !== payload.connected ||
      (prev.bitrateKbps > 0) !== (payload.bitrateKbps > 0) ||
      Math.abs(prev.bitrateKbps - payload.bitrateKbps) >= 350;

    globalThis.__cachedRistTelemetry = payload;
    globalThis.__cachedRistTelemetryTime = now;

    const lastWrite = globalThis.__lastKvRistWriteTime || 0;
    if (stateChanged || now - lastWrite >= RIST_KV_WRITE_THROTTLE_MS) {
      globalThis.__lastKvRistWriteTime = now;
      try {
        await kv.set(RIST_KV_KEY, payload, { ex: 60 });
      } catch (kvErr) {
        OverlayLogger.warn('KV write failed in rist-stats POST:', kvErr);
      }
    }

    return NextResponse.json({ success: true, timestamp: now });
  } catch (err: any) {
    OverlayLogger.error('Failed to process rist-stats POST:', err);
    return NextResponse.json({ success: false, error: err?.message || 'Server error' }, { status: 500 });
  }
}

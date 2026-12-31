// Unified Stream Ingest Bitrate & RTT Resolver (Belabox SRT + RIST)
// Supports Auto mode (automatically uses whichever feed is live — Belabox or RIST),
// manual Belabox-only or RIST-only modes, local PC / LAN RIST stats endpoints,
// and cloud RIST telemetry fallback for remote dashboards & chat commands.

import type { BitrateSourceMode, OverlaySettings } from '@/types/settings';
import { fetchBitrateStats, isLocalNetworkUrl, type BitrateStatsData } from '@/utils/api-utils';

export type IngestProtocol = 'belabox' | 'rist';

export const DEFAULT_LOCAL_RIST_BRIDGE_URL = 'http://127.0.0.1:4849/stats';
export const CLOUD_RIST_PUSH_URL = '/api/rist-stats';

export function isCloudRistPushUrl(raw?: string): boolean {
  const trimmed = (raw || '').trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === '/api/rist-stats' || trimmed.startsWith('/api/rist-stats?')) return true;
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return parsed.pathname.replace(/\/$/, '') === '/api/rist-stats';
  } catch {
    return false;
  }
}

export interface ActiveIngestStats {
  bitrateKbps: number;
  rttMs?: number;
  protocol: IngestProtocol;
  sourceLabel: string;
  quality?: number;
  activeLinks?: number;
  nacksPerSec?: number;
  streamName?: string;
  connected: boolean;
  viaCloudTelemetry?: boolean;
}

export interface IngestConfigSummary {
  mode: BitrateSourceMode;
  belaboxUrl: string;
  ristUrl: string;
  ristStreamName: string;
  hasBelabox: boolean;
  hasRist: boolean;
  hasAnySource: boolean;
}

export function normalizeStatsUrl(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function resolveBelaboxStatsUrl(settings: Partial<OverlaySettings>): string {
  const rawKey = (settings.belaboxPublisherKey || '').trim();
  if (rawKey) {
    return /^https?:\/\//i.test(rawKey)
      ? rawKey
      : `https://stats.srt.belabox.net/${encodeURIComponent(rawKey)}`;
  }
  return normalizeStatsUrl(settings.belaboxUrl);
}

export function resolveRistStatsUrl(settings: Partial<OverlaySettings>): string {
  const explicit = normalizeStatsUrl(settings.ristStatsUrl);
  if (explicit) return explicit;
  // In explicit RIST mode with no explicit URL, use Overlay 3.0 Cloud Push (/api/rist-stats, e.g. IRLStudio app)
  if (settings.bitrateSourceMode === 'rist') {
    return CLOUD_RIST_PUSH_URL;
  }
  return '';
}

export function getIngestConfigSummary(settings: Partial<OverlaySettings>): IngestConfigSummary {
  const mode: BitrateSourceMode =
    settings.bitrateSourceMode === 'belabox' || settings.bitrateSourceMode === 'rist'
      ? settings.bitrateSourceMode
      : 'auto';

  const belaboxUrl = resolveBelaboxStatsUrl(settings);
  const ristUrl = resolveRistStatsUrl(settings);
  const ristStreamName = (settings.ristStreamName || '').trim();

  return {
    mode,
    belaboxUrl,
    ristUrl,
    ristStreamName,
    hasBelabox: Boolean(belaboxUrl),
    hasRist: Boolean(ristUrl),
    hasAnySource: Boolean(belaboxUrl || ristUrl),
  };
}

export function formatIngestLabel(protocol?: IngestProtocol | null): string {
  if (protocol === 'rist') return 'RIST';
  if (protocol === 'belabox') return 'Belabox (SRT)';
  return 'Ingest';
}

// Remember last live protocol so Auto mode polls the active feed first without double requests
let lastLiveProtocol: IngestProtocol | null = null;
let lastCloudRistMirrorAt = 0;
let lastCloudRistMirrorState: { connected: boolean; bitrateKbps: number } | null = null;

async function fetchCloudRistFallback(): Promise<ActiveIngestStats | null> {
  if (typeof window === 'undefined') return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`/api/rist-stats?t=${Date.now()}`, {
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || data.stale) return null;
    const bitrateKbps = typeof data.bitrateKbps === 'number' ? Math.max(0, Math.round(data.bitrateKbps)) : 0;
    const connected = Boolean(data.connected && bitrateKbps > 0);
    return {
      bitrateKbps,
      ...(typeof data.rttMs === 'number' ? { rttMs: data.rttMs } : {}),
      ...(typeof data.quality === 'number' ? { quality: data.quality } : {}),
      ...(typeof data.activeLinks === 'number' ? { activeLinks: data.activeLinks } : {}),
      ...(typeof data.nacksPerSec === 'number' ? { nacksPerSec: data.nacksPerSec } : {}),
      ...(typeof data.streamName === 'string' ? { streamName: data.streamName } : {}),
      protocol: 'rist',
      sourceLabel: 'RIST (Cloud Relay)',
      connected,
      viaCloudTelemetry: true,
    };
  } catch {
    return null;
  }
}

function toActiveIngest(
  raw: BitrateStatsData | null,
  protocol: IngestProtocol
): ActiveIngestStats | null {
  if (!raw) return null;
  const bitrateKbps = Math.max(0, Math.round(raw.bitrateKbps || 0));
  return {
    bitrateKbps,
    ...(raw.rttMs !== undefined ? { rttMs: raw.rttMs } : {}),
    ...(raw.quality !== undefined ? { quality: raw.quality } : {}),
    ...(raw.activeLinks !== undefined ? { activeLinks: raw.activeLinks } : {}),
    ...(raw.nacksPerSec !== undefined ? { nacksPerSec: raw.nacksPerSec } : {}),
    ...(raw.streamName ? { streamName: raw.streamName } : {}),
    protocol,
    sourceLabel: formatIngestLabel(protocol),
    connected: raw.connected !== undefined ? Boolean(raw.connected && bitrateKbps > 0) : bitrateKbps > 0,
  };
}

/**
 * Mirrors fresh locally-polled RIST stats to Overlay3.0 cloud (/api/rist-stats) so that
 * remote phone dashboards and cloud chat commands (!bitrate, !rist) stay live.
 */
export function mirrorLocalRistStatsToCloud(stats: ActiveIngestStats | null): void {
  if (typeof window === 'undefined' || !stats || stats.protocol !== 'rist' || stats.viaCloudTelemetry) {
    return;
  }

  const now = Date.now();
  const prev = lastCloudRistMirrorState;
  const stateChanged =
    !prev ||
    prev.connected !== stats.connected ||
    (prev.bitrateKbps > 0) !== (stats.bitrateKbps > 0) ||
    Math.abs(prev.bitrateKbps - stats.bitrateKbps) >= 400;

  const throttleMs = stats.connected ? 6000 : 20000;
  if (!stateChanged && now - lastCloudRistMirrorAt < throttleMs) {
    return;
  }

  lastCloudRistMirrorAt = now;
  lastCloudRistMirrorState = { connected: stats.connected, bitrateKbps: stats.bitrateKbps };

  fetch('/api/rist-stats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      connected: stats.connected,
      bitrateKbps: stats.bitrateKbps,
      rttMs: stats.rttMs,
      quality: stats.quality,
      activeLinks: stats.activeLinks,
      nacksPerSec: stats.nacksPerSec,
      streamName: stats.streamName,
      source: 'local-browser',
    }),
  }).catch(() => {});
}

export interface FetchActiveIngestOptions {
  /** Allow reading cloud-mirrored RIST stats when local RIST IP is unreachable (e.g. phone dashboard). */
  allowCloudRistFallback?: boolean;
  /** Mirror freshly fetched local RIST stats up to /api/rist-stats for remote viewers & chat commands. */
  mirrorLocalRistToCloud?: boolean;
  /** Suppress warning logs (helpful in background auto probes). */
  silent?: boolean;
}

/**
 * Fetches live bitrate & RTT from the active ingest source (Belabox SRT, RIST, or Auto).
 * In Auto mode, whichever feed is currently live (> 0 kbps) wins automatically.
 */
export async function fetchActiveIngestStats(
  settings: Partial<OverlaySettings>,
  options: FetchActiveIngestOptions = {}
): Promise<ActiveIngestStats | null> {
  const cfg = getIngestConfigSummary(settings);
  const { allowCloudRistFallback = true, mirrorLocalRistToCloud = false, silent = false } = options;

  const pollBelabox = async (isSilent: boolean): Promise<ActiveIngestStats | null> => {
    if (!cfg.belaboxUrl) return null;
    const raw = await fetchBitrateStats(cfg.belaboxUrl, '', { silent: isSilent });
    return toActiveIngest(raw, 'belabox');
  };

  const pollRist = async (isSilent: boolean): Promise<ActiveIngestStats | null> => {
    // Cloud Push mode (/api/rist-stats — e.g. IRLStudio Android app pushing directly to Overlay 3.0)
    if (isCloudRistPushUrl(cfg.ristUrl)) {
      if (allowCloudRistFallback && typeof window !== 'undefined') {
        const cloudRist = await fetchCloudRistFallback();
        if (cloudRist) return cloudRist;
      }
      return null;
    }

    let localResult: ActiveIngestStats | null = null;
    if (cfg.ristUrl) {
      const isLocal = isLocalNetworkUrl(cfg.ristUrl);
      const isCloudServer = typeof window === 'undefined' && Boolean(process.env.VERCEL);
      // On Vercel cloud serverless functions, local/LAN IPs are unreachable — rely on KV/cloud relay instead
      if (!isCloudServer || !isLocal) {
        const raw = await fetchBitrateStats(cfg.ristUrl, cfg.ristStreamName, {
          silent: isSilent,
          multipath: settings.ristMultipath !== false,
        });
        localResult = toActiveIngest(raw, 'rist');
      }
    }

    if (localResult && localResult.bitrateKbps > 0) {
      if (mirrorLocalRistToCloud) {
        mirrorLocalRistStatsToCloud(localResult);
      }
      return localResult;
    }

    // If local RIST returned reachable-offline (0 kbps), mirror offline state if we were previously live
    if (localResult && mirrorLocalRistToCloud && lastCloudRistMirrorState?.connected) {
      mirrorLocalRistStatsToCloud(localResult);
    }

    // If local RIST endpoint wasn't reachable (e.g. viewing dashboard remotely on phone), try cloud RIST relay
    if (!localResult && allowCloudRistFallback && typeof window !== 'undefined') {
      const cloudRist = await fetchCloudRistFallback();
      if (cloudRist && cloudRist.bitrateKbps > 0) {
        return cloudRist;
      }
    }

    return localResult;
  };

  // Explicit Belabox-only mode
  if (cfg.mode === 'belabox') {
    const bela = await pollBelabox(silent);
    if (bela && bela.bitrateKbps > 0) lastLiveProtocol = 'belabox';
    return bela;
  }

  // Explicit RIST-only mode
  if (cfg.mode === 'rist') {
    const rist = await pollRist(silent);
    if (rist && rist.bitrateKbps > 0) lastLiveProtocol = 'rist';
    return rist;
  }

  // AUTO MODE: use whichever is live (Belabox or RIST)
  // If only one is explicitly configured, also check cloud RIST relay if Belabox is offline
  const hasBoth = cfg.hasBelabox && cfg.hasRist;

  if (hasBoth) {
    // Poll the last-live protocol FIRST to avoid unnecessary requests to the idle source
    const firstProto: IngestProtocol = lastLiveProtocol === 'rist' ? 'rist' : 'belabox';
    const secondProto: IngestProtocol = firstProto === 'rist' ? 'belabox' : 'rist';

    const firstRes = firstProto === 'rist' ? await pollRist(true) : await pollBelabox(true);
    if (firstRes && firstRes.bitrateKbps > 0) {
      lastLiveProtocol = firstProto;
      return firstRes;
    }

    const secondRes = secondProto === 'rist' ? await pollRist(true) : await pollBelabox(true);
    if (secondRes && secondRes.bitrateKbps > 0) {
      lastLiveProtocol = secondProto;
      return secondRes;
    }

    // Both offline: return whichever endpoint responded cleanly (with 0 kbps), preferring lastLiveProtocol
    return firstRes || secondRes || null;
  }

  if (cfg.hasRist) {
    const rist = await pollRist(silent);
    if (rist && rist.bitrateKbps > 0) lastLiveProtocol = 'rist';
    return rist;
  }

  if (cfg.hasBelabox) {
    // If IRLStudio / RIST was most recently live, check cloud RIST FIRST to avoid Belabox 404 latency every tick
    if (lastLiveProtocol === 'rist' && allowCloudRistFallback && typeof window !== 'undefined') {
      const cloudRist = await fetchCloudRistFallback();
      if (cloudRist && cloudRist.bitrateKbps > 0) {
        lastLiveProtocol = 'rist';
        return cloudRist;
      }
    }

    const bela = await pollBelabox(silent);
    if (bela && bela.bitrateKbps > 0) {
      lastLiveProtocol = 'belabox';
      return bela;
    }
    // Even if ristStatsUrl isn't set yet, check cloud RIST telemetry if IRLStudio pushed to /api/rist-stats
    if (allowCloudRistFallback && typeof window !== 'undefined') {
      const cloudRist = await fetchCloudRistFallback();
      if (cloudRist && cloudRist.bitrateKbps > 0) {
        lastLiveProtocol = 'rist';
        return cloudRist;
      }
    }
    return bela;
  }

  // Neither URL configured: still check cloud RIST telemetry if pushed from local bridge / app
  if (allowCloudRistFallback && typeof window !== 'undefined') {
    const cloudRist = await fetchCloudRistFallback();
    if (cloudRist && cloudRist.bitrateKbps > 0) {
      lastLiveProtocol = 'rist';
      return cloudRist;
    }
  }

  return null;
}

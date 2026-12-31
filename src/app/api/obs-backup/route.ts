import { createHash } from 'crypto';
import { gunzipSync, gzipSync } from 'zlib';
import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { logKVUsage, verifyAdminOrOverlayAuth, verifyAuth } from '@/lib/api-auth';
import { OverlayLogger } from '@/lib/logger';
import { buildStableSnapshotFingerprint } from '@/lib/obs-backup';
import type { ObsBackupMetadata, ObsBackupSnapshot } from '@/types/obs-backup';

export const dynamic = 'force-dynamic';

const OBS_BACKUP_INDEX_KEY = 'obs_backup_index';
const OBS_BACKUP_DATA_PREFIX = 'obs_backup_data:';
const MAX_OBS_BACKUPS = 7;
const MAX_RAW_SNAPSHOT_BYTES = 2_500_000; // 2.5 MB raw JSON safety cap
const INDEX_RAM_TTL_MS = 30_000;

interface StoredObsBackupPayload {
  compressed: string; // base64-encoded gzip JSON
}

declare global {
  var __cachedObsBackupIndex: ObsBackupMetadata[] | undefined;
  var __cachedObsBackupIndexTime: number | undefined;
}

function isValidBackupId(id: string): boolean {
  return /^obs_[0-9]{10,16}_[a-z0-9]{4,16}$/i.test(id);
}

async function loadBackupIndex(forceFresh = false): Promise<ObsBackupMetadata[]> {
  const now = Date.now();
  if (
    !forceFresh &&
    Array.isArray(globalThis.__cachedObsBackupIndex) &&
    now - (globalThis.__cachedObsBackupIndexTime || 0) < INDEX_RAM_TTL_MS
  ) {
    return globalThis.__cachedObsBackupIndex;
  }

  try {
    logKVUsage('read');
    const raw = await kv.get<ObsBackupMetadata[]>(OBS_BACKUP_INDEX_KEY);
    const list = Array.isArray(raw) ? raw : [];
    globalThis.__cachedObsBackupIndex = list;
    globalThis.__cachedObsBackupIndexTime = now;
    return list;
  } catch (err) {
    OverlayLogger.warn('KV read failed in obs-backup loadBackupIndex:', err);
    return Array.isArray(globalThis.__cachedObsBackupIndex) ? globalThis.__cachedObsBackupIndex : [];
  }
}

function countSnapshotFilters(snapshot: ObsBackupSnapshot): number {
  let total = 0;
  for (const inp of snapshot.inputs || []) {
    if (Array.isArray(inp?.filters)) total += inp.filters.length;
  }
  for (const sc of snapshot.scenes || []) {
    if (Array.isArray(sc?.filters)) total += sc.filters.length;
  }
  return total;
}

function sanitizeIncomingSnapshot(raw: any): ObsBackupSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.scenes) || !Array.isArray(raw.inputs)) return null;

  // Enforce stream key redaction server-side as defense in depth
  let streamService = raw.streamService;
  if (streamService && typeof streamService === 'object' && streamService.settings && typeof streamService.settings === 'object') {
    const cleanSvcSettings = { ...streamService.settings };
    let redacted = Boolean(streamService.keyRedacted);
    for (const secretField of ['key', 'password', 'stream_key', 'bearer_token', 'token']) {
      if (secretField in cleanSvcSettings && cleanSvcSettings[secretField] && cleanSvcSettings[secretField] !== '[REDACTED]') {
        cleanSvcSettings[secretField] = '[REDACTED]';
        redacted = true;
      }
    }
    streamService = { ...streamService, keyRedacted: redacted, settings: cleanSvcSettings };
  }

  const reason: 'auto' | 'manual' | 'import' =
    raw.reason === 'manual' || raw.reason === 'import' ? raw.reason : 'auto';

  return {
    version: 1,
    capturedAt: typeof raw.capturedAt === 'number' && Number.isFinite(raw.capturedAt) ? raw.capturedAt : Date.now(),
    reason,
    ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim().slice(0, 80) } : {}),
    obsVersion: String(raw.obsVersion || 'unknown').slice(0, 40),
    ...(typeof raw.obsWebSocketVersion === 'string' ? { obsWebSocketVersion: raw.obsWebSocketVersion.slice(0, 40) } : {}),
    ...(typeof raw.platform === 'string' ? { platform: raw.platform.slice(0, 40) } : {}),
    profileName: String(raw.profileName || 'Default').slice(0, 120),
    ...(Array.isArray(raw.profiles) ? { profiles: raw.profiles.slice(0, 100).map((p: any) => String(p).slice(0, 120)) } : {}),
    sceneCollectionName: String(raw.sceneCollectionName || 'Default').slice(0, 120),
    ...(Array.isArray(raw.sceneCollections)
      ? { sceneCollections: raw.sceneCollections.slice(0, 100).map((c: any) => String(c).slice(0, 120)) }
      : {}),
    ...(typeof raw.currentProgramSceneName === 'string'
      ? { currentProgramSceneName: raw.currentProgramSceneName.slice(0, 120) }
      : {}),
    ...(typeof raw.currentSceneTransitionName === 'string'
      ? { currentSceneTransitionName: raw.currentSceneTransitionName.slice(0, 120) }
      : {}),
    ...(typeof raw.currentSceneTransitionDuration === 'number' && Number.isFinite(raw.currentSceneTransitionDuration)
      ? { currentSceneTransitionDuration: Math.max(0, Math.round(raw.currentSceneTransitionDuration)) }
      : {}),
    ...(raw.videoSettings && typeof raw.videoSettings === 'object' ? { videoSettings: raw.videoSettings } : {}),
    ...(streamService ? { streamService } : {}),
    inputs: raw.inputs,
    scenes: raw.scenes,
  };
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const url = new URL(req.url);
  const metaOnly = url.searchParams.get('meta') === '1';
  const id = url.searchParams.get('id')?.trim() || '';

  // Lightweight metadata check can be called by /overlay (X-Overlay-Key) or Admin
  if (metaOnly) {
    const role = await verifyAdminOrOverlayAuth(req);
    if (!role) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const index = await loadBackupIndex(false);
    const latest = index[0] || null;
    return NextResponse.json(
      {
        count: index.length,
        latestHash: latest?.contentHash || null,
        latestCreatedAt: latest?.createdAt || 0,
        latestId: latest?.id || null,
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  }

  // Full backup listing and snapshot downloads are strictly Admin-only
  const isAdmin = await verifyAuth();
  if (!isAdmin) {
    return NextResponse.json({ error: 'Unauthorized — Admin login required' }, { status: 401 });
  }

  if (id) {
    if (!isValidBackupId(id)) {
      return NextResponse.json({ error: 'Invalid backup ID' }, { status: 400 });
    }
    try {
      logKVUsage('read');
      const stored = await kv.get<StoredObsBackupPayload | ObsBackupSnapshot>(`${OBS_BACKUP_DATA_PREFIX}${id}`);
      if (!stored) {
        return NextResponse.json({ error: 'Backup not found' }, { status: 404 });
      }
      let snapshot: ObsBackupSnapshot;
      if ('compressed' in stored && typeof stored.compressed === 'string') {
        const jsonStr = gunzipSync(Buffer.from(stored.compressed, 'base64')).toString('utf8');
        snapshot = JSON.parse(jsonStr);
      } else {
        snapshot = stored as ObsBackupSnapshot;
      }
      return NextResponse.json(
        { success: true, id, snapshot },
        { headers: { 'Cache-Control': 'private, no-store' } }
      );
    } catch (err: any) {
      OverlayLogger.error('Failed to load OBS backup snapshot:', err);
      return NextResponse.json({ error: 'Failed to read backup snapshot' }, { status: 500 });
    }
  }

  const index = await loadBackupIndex(true);
  return NextResponse.json(
    {
      success: true,
      maxBackups: MAX_OBS_BACKUPS,
      backups: index,
    },
    { headers: { 'Cache-Control': 'private, no-store' } }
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
      return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
    }

    const snapshot = sanitizeIncomingSnapshot(body.snapshot ?? body);
    if (!snapshot) {
      return NextResponse.json(
        { success: false, error: 'Invalid OBS backup snapshot (missing scenes or inputs array)' },
        { status: 400 }
      );
    }

    const rawJson = JSON.stringify(snapshot);
    const sizeBytes = Buffer.byteLength(rawJson, 'utf8');
    if (sizeBytes > MAX_RAW_SNAPSHOT_BYTES) {
      return NextResponse.json(
        { success: false, error: `OBS snapshot exceeds ${Math.round(MAX_RAW_SNAPSHOT_BYTES / 1024)} KB size limit` },
        { status: 413 }
      );
    }

    const canonical = buildStableSnapshotFingerprint(snapshot);
    const serverHash = createHash('sha256').update(canonical).digest('hex').slice(0, 24);
    const force = Boolean(body.force);
    const existingIndex = await loadBackupIndex(true);

    // Deduplicate automatic snapshots when OBS setup has not changed (0 KV writes!)
    if (!force && existingIndex.length > 0 && existingIndex[0].contentHash === serverHash) {
      return NextResponse.json({
        success: true,
        skipped: true,
        unchanged: true,
        backup: existingIndex[0],
      });
    }

    const gzBuffer = gzipSync(Buffer.from(rawJson, 'utf8'), { level: 9 });
    const compressedBase64 = gzBuffer.toString('base64');
    const now = Date.now();
    const id = `obs_${now}_${serverHash.slice(0, 8)}`;

    const meta: ObsBackupMetadata = {
      id,
      createdAt: now,
      reason: snapshot.reason,
      ...(snapshot.label ? { label: snapshot.label } : {}),
      obsVersion: snapshot.obsVersion,
      profileName: snapshot.profileName,
      sceneCollectionName: snapshot.sceneCollectionName,
      sceneCount: snapshot.scenes.length,
      inputCount: snapshot.inputs.length,
      filterCount: countSnapshotFilters(snapshot),
      contentHash: serverHash,
      sizeBytes,
      compressedBytes: gzBuffer.byteLength,
    };

    const nextIndex = [meta, ...existingIndex.filter((item) => item.id !== id)];
    const toDelete = nextIndex.slice(MAX_OBS_BACKUPS);
    const trimmedIndex = nextIndex.slice(0, MAX_OBS_BACKUPS);

    const storedPayload: StoredObsBackupPayload = { compressed: compressedBase64 };
    await Promise.all([
      kv.set(`${OBS_BACKUP_DATA_PREFIX}${id}`, storedPayload),
      kv.set(OBS_BACKUP_INDEX_KEY, trimmedIndex),
      ...toDelete.map((old) => kv.del(`${OBS_BACKUP_DATA_PREFIX}${old.id}`).catch(() => {})),
    ]);
    logKVUsage('write');

    globalThis.__cachedObsBackupIndex = trimmedIndex;
    globalThis.__cachedObsBackupIndexTime = now;

    return NextResponse.json({
      success: true,
      skipped: false,
      backup: meta,
      backups: trimmedIndex,
    });
  } catch (err: any) {
    OverlayLogger.error('Failed to save OBS backup:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to save OBS backup' },
      { status: 500 }
    );
  }
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  const isAdmin = await verifyAuth();
  if (!isAdmin) {
    return NextResponse.json({ success: false, error: 'Unauthorized — Admin login required' }, { status: 401 });
  }

  const url = new URL(req.url);
  const id = url.searchParams.get('id')?.trim() || '';
  if (!isValidBackupId(id)) {
    return NextResponse.json({ success: false, error: 'Invalid backup ID' }, { status: 400 });
  }

  try {
    const existingIndex = await loadBackupIndex(true);
    const nextIndex = existingIndex.filter((item) => item.id !== id);
    await Promise.all([
      kv.del(`${OBS_BACKUP_DATA_PREFIX}${id}`),
      kv.set(OBS_BACKUP_INDEX_KEY, nextIndex),
    ]);
    logKVUsage('write');

    globalThis.__cachedObsBackupIndex = nextIndex;
    globalThis.__cachedObsBackupIndexTime = Date.now();

    return NextResponse.json({ success: true, backups: nextIndex });
  } catch (err: any) {
    OverlayLogger.error('Failed to delete OBS backup:', err);
    return NextResponse.json({ success: false, error: 'Failed to delete OBS backup' }, { status: 500 });
  }
}

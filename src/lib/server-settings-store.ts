import { kv } from '@vercel/kv';
import { broadcastSettings } from '@/lib/settings-broadcast';
import { OverlayLogger } from '@/lib/logger';
import { DEFAULT_OVERLAY_SETTINGS, OverlaySettings } from '@/types/settings';

/** Reads the latest settings from Vercel KV, falling back to in-memory lambda cache on transient failures. */
export async function loadLatestOverlaySettings(): Promise<OverlaySettings | null> {
  let current: OverlaySettings | null =
    typeof globalThis !== 'undefined' ? (globalThis.__cachedOverlaySettings as OverlaySettings) || null : null;

  try {
    const kvSettings = (await kv.get('overlay_settings')) as OverlaySettings | null;
    if (kvSettings && typeof kvSettings === 'object') {
      current = kvSettings;
    }
  } catch (err) {
    OverlayLogger.warn('KV read failed (using in-memory fallback):', err);
  }

  return current;
}

/** Updates in-memory cache, persists settings + modified timestamp to KV, and notifies connected SSE streams. */
export async function persistOverlaySettings(updatedSettings: OverlaySettings): Promise<void> {
  const now = Date.now();
  if (typeof globalThis !== 'undefined') {
    globalThis.__cachedOverlaySettings = updatedSettings;
    globalThis.__cachedOverlaySettingsTime = now;
    globalThis.__cachedOverlayModifiedTime = now;
    globalThis.sseCacheInvalidated = now;
  }

  try {
    await Promise.all([
      kv.set('overlay_settings', updatedSettings),
      kv.set('overlay_settings_modified', now),
    ]);
  } catch (err) {
    OverlayLogger.warn('KV save failed (using memory cache):', err);
  }

  await broadcastSettings(updatedSettings);
}

/** Merges a partial patch onto the freshest KV settings right before persisting so concurrent YouTube updates do not clobber each other. */
export async function patchLatestOverlaySettings(
  patch: Partial<OverlaySettings>
): Promise<OverlaySettings> {
  const current = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
  const next: OverlaySettings = { ...current, ...patch };
  await persistOverlaySettings(next);
  return next;
}


import type {
  ObsBackupFilter,
  ObsBackupInput,
  ObsBackupScene,
  ObsBackupSceneItem,
  ObsBackupSnapshot,
  ObsBackupStreamService,
  ObsBackupVideoSettings,
  ObsRestoreOptions,
  ObsRestoreResult,
} from '@/types/obs-backup';
import { DEFAULT_OBS_RESTORE_OPTIONS } from '@/types/obs-backup';
import type { OverlaySettings } from '@/types/settings';
import { formatObsError } from '@/lib/obs-helper';

const LOCAL_STATE_KEY = 'obs_backup_last_state_v1';
const MIN_CHANGE_COOLDOWN_MS = 15 * 60 * 1000; // Never auto-upload more often than once every 15 min
const CLOUD_VERIFY_TTL_MS = 6 * 60 * 60 * 1000; // Re-verify cloud metadata at most every 6h when hash unchanged

let activeAutoBackupPromise: Promise<any> | null = null;

interface LocalAutoBackupState {
  hash: string;
  uploadedAt: number;
  verifiedAt: number;
}

function readLocalAutoState(): LocalAutoBackupState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LOCAL_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.hash === 'string') {
      return {
        hash: parsed.hash,
        uploadedAt: Number(parsed.uploadedAt || 0),
        verifiedAt: Number(parsed.verifiedAt || 0),
      };
    }
  } catch {}
  return null;
}

function writeLocalAutoState(state: LocalAutoBackupState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(state));
  } catch {}
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = nextIdx++;
      if (current >= items.length) break;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

function sanitizeFilters(rawFilters: any): ObsBackupFilter[] {
  if (!Array.isArray(rawFilters)) return [];
  return rawFilters
    .filter((f: any) => f && typeof f.filterName === 'string' && typeof f.filterKind === 'string')
    .map((f: any, idx: number) => ({
      filterName: String(f.filterName),
      filterKind: String(f.filterKind),
      filterEnabled: Boolean(f.filterEnabled),
      filterIndex: typeof f.filterIndex === 'number' ? f.filterIndex : idx,
      filterSettings: f.filterSettings && typeof f.filterSettings === 'object' ? f.filterSettings : {},
    }));
}

function sanitizeStreamService(raw: any): ObsBackupStreamService | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const streamServiceType = String(raw.streamServiceType || '');
  const rawSettings = raw.streamServiceSettings && typeof raw.streamServiceSettings === 'object'
    ? { ...raw.streamServiceSettings }
    : {};
  let keyRedacted = false;
  for (const secretField of ['key', 'password', 'stream_key', 'bearer_token', 'token']) {
    if (secretField in rawSettings && rawSettings[secretField]) {
      rawSettings[secretField] = '[REDACTED]';
      keyRedacted = true;
    }
  }
  return {
    streamServiceType,
    ...(typeof rawSettings.service === 'string' ? { service: rawSettings.service } : {}),
    ...(typeof rawSettings.server === 'string' ? { server: rawSettings.server } : {}),
    ...(keyRedacted ? { keyRedacted: true } : {}),
    settings: rawSettings,
  };
}

/**
 * Strips read-only and invalid transform properties returned by GetSceneItemList
 * so OBS WebSocket v5 SetSceneItemTransform accepts the payload reliably.
 */
export function sanitizeObsSceneItemTransform(raw: any): Record<string, any> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, any> = {};
  const numericFields = [
    'positionX',
    'positionY',
    'rotation',
    'scaleX',
    'scaleY',
    'alignment',
    'cropLeft',
    'cropRight',
    'cropTop',
    'cropBottom',
    'boundsAlignment',
  ] as const;

  for (const key of numericFields) {
    const val = raw[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
    }
  }

  if (typeof raw.boundsType === 'string' && raw.boundsType) {
    out.boundsType = raw.boundsType;
    if (raw.boundsType !== 'OBS_BOUNDS_NONE') {
      if (typeof raw.boundsWidth === 'number' && Number.isFinite(raw.boundsWidth) && raw.boundsWidth >= 1) {
        out.boundsWidth = raw.boundsWidth;
      }
      if (typeof raw.boundsHeight === 'number' && Number.isFinite(raw.boundsHeight) && raw.boundsHeight >= 1) {
        out.boundsHeight = raw.boundsHeight;
      }
    }
  }

  return out;
}

function mapRawSceneItem(raw: any, fallbackIndex: number): ObsBackupSceneItem {
  return {
    sourceName: String(raw?.sourceName || ''),
    sourceType: typeof raw?.sourceType === 'string' ? raw.sourceType : undefined,
    inputKind: raw?.inputKind !== undefined ? raw.inputKind : undefined,
    isGroup: Boolean(raw?.isGroup),
    sceneItemEnabled: Boolean(raw?.sceneItemEnabled),
    sceneItemLocked: Boolean(raw?.sceneItemLocked),
    sceneItemIndex: typeof raw?.sceneItemIndex === 'number' ? raw.sceneItemIndex : fallbackIndex,
    sceneItemBlendMode: typeof raw?.sceneItemBlendMode === 'string' ? raw.sceneItemBlendMode : undefined,
    sceneItemTransform:
      raw?.sceneItemTransform && typeof raw.sceneItemTransform === 'object'
        ? sanitizeObsSceneItemTransform(raw.sceneItemTransform)
        : undefined,
  };
}

/**
 * Captures a complete OBS Studio configuration snapshot via OBS WebSocket v5:
 * scenes, scene items (including nested groups), transforms, visibility, lock,
 * all inputs (Browser/RIST/Media/Text/Audio settings), filters, transitions, and video settings.
 * Stream keys are automatically redacted.
 */
export async function captureObsSnapshot(
  obs: any,
  reason: 'auto' | 'manual' = 'auto',
  label?: string
): Promise<ObsBackupSnapshot> {
  if (!obs || typeof obs.call !== 'function') {
    throw new Error('OBS WebSocket is not connected');
  }

  const [
    versionRes,
    profileRes,
    collectionRes,
    videoRes,
    streamServiceRes,
    transitionRes,
    inputListRes,
    sceneListRes,
  ] = await Promise.all([
    obs.call('GetVersion').catch(() => null),
    obs.call('GetProfileList').catch(() => null),
    obs.call('GetSceneCollectionList').catch(() => null),
    obs.call('GetVideoSettings').catch(() => null),
    obs.call('GetStreamServiceSettings').catch(() => null),
    obs.call('GetSceneTransitionList').catch(() => null),
    obs.call('GetInputList').catch(() => ({ inputs: [] })),
    obs.call('GetSceneList').catch(() => ({ scenes: [] })),
  ]);

  const rawInputs: any[] = Array.isArray(inputListRes?.inputs) ? inputListRes.inputs : [];
  const rawScenes: any[] = Array.isArray(sceneListRes?.scenes) ? sceneListRes.scenes : [];

  if (rawScenes.length === 0 && rawInputs.length === 0) {
    throw new Error('OBS returned no scenes or inputs — verify OBS WebSocket v5 is enabled');
  }

  // Capture per-input settings, audio state, and filters with bounded concurrency
  const inputs: ObsBackupInput[] = await mapWithConcurrency(rawInputs, 6, async (inp: any) => {
    const inputName = String(inp?.inputName || '');
    const inputKind = String(inp?.inputKind || '');
    const unversionedInputKind =
      typeof inp?.unversionedInputKind === 'string' ? inp.unversionedInputKind : undefined;

    const [settingsRes, muteRes, volRes, monitorRes, syncRes, filtersRes] = await Promise.all([
      obs.call('GetInputSettings', { inputName }).catch(() => null),
      obs.call('GetInputMute', { inputName }).catch(() => null),
      obs.call('GetInputVolume', { inputName }).catch(() => null),
      obs.call('GetInputAudioMonitorType', { inputName }).catch(() => null),
      obs.call('GetInputAudioSyncOffset', { inputName }).catch(() => null),
      obs.call('GetSourceFilterList', { sourceName: inputName }).catch(() => null),
    ]);

    return {
      inputName,
      inputKind: String(settingsRes?.inputKind || inputKind),
      ...(unversionedInputKind ? { unversionedInputKind } : {}),
      inputSettings:
        settingsRes?.inputSettings && typeof settingsRes.inputSettings === 'object'
          ? settingsRes.inputSettings
          : {},
      ...(typeof muteRes?.inputMuted === 'boolean' ? { inputMuted: muteRes.inputMuted } : {}),
      ...(typeof volRes?.inputVolumeDb === 'number' && Number.isFinite(volRes.inputVolumeDb)
        ? { inputVolumeDb: volRes.inputVolumeDb }
        : {}),
      ...(typeof volRes?.inputVolumeMul === 'number' && Number.isFinite(volRes.inputVolumeMul)
        ? { inputVolumeMul: volRes.inputVolumeMul }
        : {}),
      ...(typeof monitorRes?.monitorType === 'string' ? { monitorType: monitorRes.monitorType } : {}),
      ...(typeof syncRes?.inputAudioSyncOffset === 'number' && Number.isFinite(syncRes.inputAudioSyncOffset)
        ? { audioSyncOffset: syncRes.inputAudioSyncOffset }
        : {}),
      filters: sanitizeFilters(filtersRes?.filters),
    };
  });

  // Capture all scenes, scene items (including nested groups), and scene filters
  const scenes: ObsBackupScene[] = await mapWithConcurrency(rawScenes, 4, async (sc: any, idx: number) => {
    const sceneName = String(sc?.sceneName || sc?.name || '');
    const sceneIndex = typeof sc?.sceneIndex === 'number' ? sc.sceneIndex : idx;

    const [itemsRes, filtersRes] = await Promise.all([
      obs.call('GetSceneItemList', { sceneName }).catch(() => ({ sceneItems: [] })),
      obs.call('GetSourceFilterList', { sourceName: sceneName }).catch(() => null),
    ]);

    const rawItems: any[] = Array.isArray(itemsRes?.sceneItems) ? itemsRes.sceneItems : [];
    const items: ObsBackupSceneItem[] = [];

    for (let i = 0; i < rawItems.length; i++) {
      const mapped = mapRawSceneItem(rawItems[i], i);
      if (!mapped.sourceName) continue;
      if (mapped.isGroup) {
        const groupRes = await obs
          .call('GetGroupSceneItemList', { sceneName: mapped.sourceName })
          .catch(() => null);
        const rawGroupItems: any[] = Array.isArray(groupRes?.sceneItems) ? groupRes.sceneItems : [];
        mapped.groupItems = rawGroupItems
          .map((gi: any, gIdx: number) => mapRawSceneItem(gi, gIdx))
          .filter((gi) => Boolean(gi.sourceName));
      }
      items.push(mapped);
    }

    return {
      sceneName,
      sceneIndex,
      items,
      filters: sanitizeFilters(filtersRes?.filters),
    };
  });

  let videoSettings: ObsBackupVideoSettings | undefined;
  if (
    videoRes &&
    typeof videoRes.baseWidth === 'number' &&
    typeof videoRes.baseHeight === 'number'
  ) {
    videoSettings = {
      baseWidth: videoRes.baseWidth,
      baseHeight: videoRes.baseHeight,
      outputWidth: Number(videoRes.outputWidth || videoRes.baseWidth),
      outputHeight: Number(videoRes.outputHeight || videoRes.baseHeight),
      fpsNumerator: Number(videoRes.fpsNumerator || 60),
      fpsDenominator: Number(videoRes.fpsDenominator || 1),
    };
  }

  return {
    version: 1,
    capturedAt: Date.now(),
    reason,
    ...(label ? { label } : {}),
    obsVersion: String(versionRes?.obsVersion || 'unknown'),
    ...(versionRes?.obsWebSocketVersion ? { obsWebSocketVersion: String(versionRes.obsWebSocketVersion) } : {}),
    ...(versionRes?.platform ? { platform: String(versionRes.platform) } : {}),
    profileName: String(profileRes?.currentProfileName || 'Default'),
    ...(Array.isArray(profileRes?.profiles) ? { profiles: profileRes.profiles.map(String) } : {}),
    sceneCollectionName: String(collectionRes?.currentSceneCollectionName || 'Default'),
    ...(Array.isArray(collectionRes?.sceneCollections)
      ? { sceneCollections: collectionRes.sceneCollections.map(String) }
      : {}),
    ...(sceneListRes?.currentProgramSceneName
      ? { currentProgramSceneName: String(sceneListRes.currentProgramSceneName) }
      : {}),
    ...(transitionRes?.currentSceneTransitionName
      ? { currentSceneTransitionName: String(transitionRes.currentSceneTransitionName) }
      : {}),
    ...(typeof transitionRes?.currentSceneTransitionDuration === 'number'
      ? { currentSceneTransitionDuration: transitionRes.currentSceneTransitionDuration }
      : {}),
    ...(videoSettings ? { videoSettings } : {}),
    ...(streamServiceRes ? { streamService: sanitizeStreamService(streamServiceRes) } : {}),
    inputs: inputs.filter((i) => Boolean(i.inputName)),
    scenes: scenes.filter((s) => Boolean(s.sceneName)),
  };
}

/**
 * Deterministic canonical JSON payload for content hashing (excludes volatile fields
 * like capturedAt, reason, label, and currentProgramSceneName so scene switching does
 * not create false-positive backups).
 */
export function buildStableSnapshotFingerprint(snapshot: ObsBackupSnapshot): string {
  const stableObj = {
    version: snapshot.version,
    profileName: snapshot.profileName,
    sceneCollectionName: snapshot.sceneCollectionName,
    currentSceneTransitionName: snapshot.currentSceneTransitionName || '',
    currentSceneTransitionDuration: snapshot.currentSceneTransitionDuration || 0,
    videoSettings: snapshot.videoSettings || null,
    streamService: snapshot.streamService || null,
    inputs: [...snapshot.inputs].sort((a, b) => a.inputName.localeCompare(b.inputName)),
    scenes: [...snapshot.scenes].sort((a, b) => a.sceneIndex - b.sceneIndex || a.sceneName.localeCompare(b.sceneName)),
  };
  return JSON.stringify(stableObj);
}

/**
 * Computes a short hex SHA-256 content hash in the browser (with fast non-crypto fallback).
 */
export async function computeSnapshotHashClient(snapshot: ObsBackupSnapshot): Promise<string> {
  const canonical = buildStableSnapshotFingerprint(snapshot);
  try {
    if (typeof window !== 'undefined' && window.crypto?.subtle) {
      const encoded = new TextEncoder().encode(canonical);
      const digest = await window.crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 24);
    }
  } catch {}

  // Fallback FNV-1a 64-bit-ish pair
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

async function syncSourceFilters(
  obs: any,
  sourceName: string,
  filters: ObsBackupFilter[],
  warnings: string[]
): Promise<number> {
  if (!filters || filters.length === 0) return 0;
  let synced = 0;
  const existingRes = await obs.call('GetSourceFilterList', { sourceName }).catch(() => null);
  const existingNames = new Set<string>(
    Array.isArray(existingRes?.filters) ? existingRes.filters.map((f: any) => String(f.filterName)) : []
  );

  const ordered = [...filters].sort((a, b) => (a.filterIndex ?? 0) - (b.filterIndex ?? 0));
  for (const flt of ordered) {
    try {
      if (existingNames.has(flt.filterName)) {
        await obs.call('SetSourceFilterSettings', {
          sourceName,
          filterName: flt.filterName,
          filterSettings: flt.filterSettings || {},
          overlay: false,
        });
      } else {
        await obs.call('CreateSourceFilter', {
          sourceName,
          filterName: flt.filterName,
          filterKind: flt.filterKind,
          filterSettings: flt.filterSettings || {},
        });
        existingNames.add(flt.filterName);
      }
      await obs
        .call('SetSourceFilterEnabled', {
          sourceName,
          filterName: flt.filterName,
          filterEnabled: Boolean(flt.filterEnabled),
        })
        .catch(() => {});
      synced++;
    } catch (err) {
      warnings.push(`Filter "${flt.filterName}" on "${sourceName}" skipped: ${formatObsError(err)}`);
    }
  }
  return synced;
}

/**
 * Safely restores an OBS snapshot into a running OBS Studio instance via OBS WebSocket v5.
 * Additive / non-destructive: never deletes existing scenes or sources you added since the backup.
 */
export async function restoreObsSnapshot(
  obs: any,
  snapshot: ObsBackupSnapshot,
  rawOptions: Partial<ObsRestoreOptions> = {},
  onProgress?: (status: string) => void
): Promise<ObsRestoreResult> {
  if (!obs || typeof obs.call !== 'function') {
    throw new Error('OBS WebSocket is not connected');
  }
  if (!snapshot || !Array.isArray(snapshot.scenes) || !Array.isArray(snapshot.inputs)) {
    throw new Error('Invalid OBS backup snapshot format');
  }

  const options: ObsRestoreOptions = { ...DEFAULT_OBS_RESTORE_OPTIONS, ...rawOptions };
  const result: ObsRestoreResult = {
    success: true,
    scenesCreated: 0,
    scenesUpdated: 0,
    inputsCreated: 0,
    inputsUpdated: 0,
    sceneItemsSynced: 0,
    filtersSynced: 0,
    audioSynced: 0,
    videoRestored: false,
    warnings: [],
  };

  onProgress?.('Inspecting current OBS scenes & inputs...');
  const [sceneListRes, inputListRes] = await Promise.all([
    obs.call('GetSceneList').catch(() => ({ scenes: [] })),
    obs.call('GetInputList').catch(() => ({ inputs: [] })),
  ]);

  const existingScenes = new Set<string>(
    Array.isArray(sceneListRes?.scenes)
      ? sceneListRes.scenes.map((s: any) => String(s.sceneName || s.name || '')).filter(Boolean)
      : []
  );
  const existingInputs = new Set<string>(
    Array.isArray(inputListRes?.inputs)
      ? inputListRes.inputs.map((i: any) => String(i.inputName || '')).filter(Boolean)
      : []
  );

  const inputMap = new Map<string, ObsBackupInput>();
  for (const inp of snapshot.inputs) {
    if (inp?.inputName) inputMap.set(inp.inputName, inp);
  }

  // 1. Optional video resolution/FPS restore (OBS blocks this if streaming/recording)
  if (options.restoreVideoSettings && snapshot.videoSettings) {
    onProgress?.('Restoring OBS video resolution & FPS...');
    try {
      await obs.call('SetVideoSettings', {
        baseWidth: snapshot.videoSettings.baseWidth,
        baseHeight: snapshot.videoSettings.baseHeight,
        outputWidth: snapshot.videoSettings.outputWidth,
        outputHeight: snapshot.videoSettings.outputHeight,
        fpsNumerator: snapshot.videoSettings.fpsNumerator,
        fpsDenominator: snapshot.videoSettings.fpsDenominator,
      });
      result.videoRestored = true;
    } catch (err) {
      result.warnings.push(`Video settings skipped (stop stream/recording first): ${formatObsError(err)}`);
    }
  }

  // 2. Restore transition selection & duration
  if (options.restoreTransition && snapshot.currentSceneTransitionName) {
    try {
      await obs.call('SetCurrentSceneTransition', {
        transitionName: snapshot.currentSceneTransitionName,
      });
      if (typeof snapshot.currentSceneTransitionDuration === 'number') {
        await obs
          .call('SetCurrentSceneTransitionDuration', {
            transitionDuration: snapshot.currentSceneTransitionDuration,
          })
          .catch(() => {});
      }
    } catch (err) {
      result.warnings.push(`Scene transition "${snapshot.currentSceneTransitionName}" skipped: ${formatObsError(err)}`);
    }
  }

  // 3. Create all missing scenes first (so nested scene sources resolve cleanly)
  if (options.restoreScenesAndSources) {
    const orderedScenes = [...snapshot.scenes].sort((a, b) => a.sceneIndex - b.sceneIndex);
    for (const scene of orderedScenes) {
      if (!scene.sceneName) continue;
      if (!existingScenes.has(scene.sceneName)) {
        onProgress?.(`Creating scene "${scene.sceneName}"...`);
        try {
          await obs.call('CreateScene', { sceneName: scene.sceneName });
          existingScenes.add(scene.sceneName);
          result.scenesCreated++;
        } catch (err) {
          result.warnings.push(`Could not create scene "${scene.sceneName}": ${formatObsError(err)}`);
        }
      } else {
        result.scenesUpdated++;
      }
    }

    // Helper to ensure an input/source exists in a target scene (or group)
    const ensureItemInScene = async (
      targetSceneName: string,
      item: ObsBackupSceneItem,
      existingByName: Map<string, number[]>
    ): Promise<number | null> => {
      if (!item.sourceName) return null;

      // Consume existing matching sceneItemId if present in this scene
      const existingIds = existingByName.get(item.sourceName);
      if (existingIds && existingIds.length > 0) {
        return existingIds.shift()!;
      }

      // If this is a missing group, OBS WebSocket v5 cannot create groups directly
      if (item.isGroup) {
        const groupChildren = Array.isArray(item.groupItems) ? item.groupItems : [];
        result.warnings.push(
          `Group "${item.sourceName}" in "${targetSceneName}" cannot be auto-created via OBS WebSocket${
            groupChildren.length > 0 ? ` — restored its ${groupChildren.length} source(s) directly into "${targetSceneName}"` : ''
          }.`
        );
        for (const child of groupChildren) {
          const childId = await ensureItemInScene(targetSceneName, child, existingByName);
          if (childId !== null) {
            await applyItemProps(targetSceneName, childId, child);
            result.sceneItemsSynced++;
          }
        }
        return null;
      }

      // If source already exists globally (another scene or input), attach via CreateSceneItem
      if (existingInputs.has(item.sourceName) || existingScenes.has(item.sourceName)) {
        try {
          const created = await obs.call('CreateSceneItem', {
            sceneName: targetSceneName,
            sourceName: item.sourceName,
            sceneItemEnabled: Boolean(item.sceneItemEnabled),
          });
          return typeof created?.sceneItemId === 'number' ? created.sceneItemId : null;
        } catch (err) {
          result.warnings.push(
            `Could not attach "${item.sourceName}" to "${targetSceneName}": ${formatObsError(err)}`
          );
          return null;
        }
      }

      // Otherwise create a brand-new input from backed-up input definition
      const inputDef = inputMap.get(item.sourceName);
      if (!inputDef) {
        result.warnings.push(
          `Source "${item.sourceName}" in "${targetSceneName}" had no input definition and was skipped.`
        );
        return null;
      }

      try {
        const created = await obs.call('CreateInput', {
          sceneName: targetSceneName,
          inputName: inputDef.inputName,
          inputKind: inputDef.inputKind,
          inputSettings: inputDef.inputSettings || {},
          sceneItemEnabled: Boolean(item.sceneItemEnabled),
        });
        existingInputs.add(inputDef.inputName);
        result.inputsCreated++;
        return typeof created?.sceneItemId === 'number' ? created.sceneItemId : null;
      } catch (err) {
        result.warnings.push(
          `Could not create input "${inputDef.inputName}" (${inputDef.inputKind}): ${formatObsError(err)}`
        );
        return null;
      }
    };

    const applyItemProps = async (
      targetSceneName: string,
      sceneItemId: number,
      item: ObsBackupSceneItem
    ) => {
      await obs
        .call('SetSceneItemEnabled', {
          sceneName: targetSceneName,
          sceneItemId,
          sceneItemEnabled: Boolean(item.sceneItemEnabled),
        })
        .catch(() => {});

      if (options.restoreTransformsAndOrder) {
        if (item.sceneItemTransform && Object.keys(item.sceneItemTransform).length > 0) {
          const cleanTransform = sanitizeObsSceneItemTransform(item.sceneItemTransform);
          if (Object.keys(cleanTransform).length > 0) {
            await obs
              .call('SetSceneItemTransform', {
                sceneName: targetSceneName,
                sceneItemId,
                sceneItemTransform: cleanTransform,
              })
              .catch(() => {});
          }
        }
        if (item.sceneItemBlendMode) {
          await obs
            .call('SetSceneItemBlendMode', {
              sceneName: targetSceneName,
              sceneItemId,
              sceneItemBlendMode: item.sceneItemBlendMode,
            })
            .catch(() => {});
        }
        await obs
          .call('SetSceneItemLocked', {
            sceneName: targetSceneName,
            sceneItemId,
            sceneItemLocked: Boolean(item.sceneItemLocked),
          })
          .catch(() => {});
      }
    };

    // 4. Populate scenes & sync transforms/visibility/lock/order
    for (const scene of orderedScenes) {
      if (!scene.sceneName || !existingScenes.has(scene.sceneName)) continue;
      onProgress?.(`Restoring scene "${scene.sceneName}" (${scene.items.length} sources)...`);

      const currentItemsRes = await obs
        .call('GetSceneItemList', { sceneName: scene.sceneName })
        .catch(() => ({ sceneItems: [] }));
      const existingByName = new Map<string, number[]>();
      const rawCurrent: any[] = Array.isArray(currentItemsRes?.sceneItems) ? currentItemsRes.sceneItems : [];
      for (const ci of rawCurrent) {
        const name = String(ci?.sourceName || '');
        const id = Number(ci?.sceneItemId);
        if (!name || !Number.isFinite(id)) continue;
        const arr = existingByName.get(name) || [];
        arr.push(id);
        existingByName.set(name, arr);
      }

      const orderedItems = [...scene.items].sort((a, b) => a.sceneItemIndex - b.sceneItemIndex);
      const syncedOrder: Array<{ sceneItemId: number; targetIndex: number }> = [];

      for (const item of orderedItems) {
        const sceneItemId = await ensureItemInScene(scene.sceneName, item, existingByName);
        if (sceneItemId === null) continue;
        await applyItemProps(scene.sceneName, sceneItemId, item);
        syncedOrder.push({ sceneItemId, targetIndex: item.sceneItemIndex });
        result.sceneItemsSynced++;

        // If group already existed, also sync its child properties
        if (item.isGroup && Array.isArray(item.groupItems) && item.groupItems.length > 0) {
          const curGroupRes = await obs
            .call('GetGroupSceneItemList', { sceneName: item.sourceName })
            .catch(() => ({ sceneItems: [] }));
          const groupExistingByName = new Map<string, number[]>();
          const rawGroupCur: any[] = Array.isArray(curGroupRes?.sceneItems) ? curGroupRes.sceneItems : [];
          for (const gci of rawGroupCur) {
            const gName = String(gci?.sourceName || '');
            const gId = Number(gci?.sceneItemId);
            if (!gName || !Number.isFinite(gId)) continue;
            const arr = groupExistingByName.get(gName) || [];
            arr.push(gId);
            groupExistingByName.set(gName, arr);
          }
          for (const gChild of item.groupItems) {
            const gIds = groupExistingByName.get(gChild.sourceName);
            if (gIds && gIds.length > 0) {
              const gId = gIds.shift()!;
              await applyItemProps(item.sourceName, gId, gChild);
              result.sceneItemsSynced++;
            }
          }
        }
      }

      if (options.restoreTransformsAndOrder && syncedOrder.length > 1) {
        for (const entry of syncedOrder) {
          await obs
            .call('SetSceneItemIndex', {
              sceneName: scene.sceneName,
              sceneItemId: entry.sceneItemId,
              sceneItemIndex: entry.targetIndex,
            })
            .catch(() => {});
        }
      }

      if (options.restoreFilters && scene.filters.length > 0) {
        result.filtersSynced += await syncSourceFilters(obs, scene.sceneName, scene.filters, result.warnings);
      }
    }

    // 5. Update input settings for all existing inputs (e.g., Browser URLs, RIST URLs, Text)
    onProgress?.(`Syncing ${snapshot.inputs.length} input settings...`);
    for (const inp of snapshot.inputs) {
      if (!inp?.inputName || !existingInputs.has(inp.inputName)) continue;
      try {
        await obs.call('SetInputSettings', {
          inputName: inp.inputName,
          inputSettings: inp.inputSettings || {},
          overlay: false,
        });
        result.inputsUpdated++;
      } catch (err) {
        result.warnings.push(`Input "${inp.inputName}" settings skipped: ${formatObsError(err)}`);
      }
    }
  }

  // 6. Restore audio state (mute, volume, monitor type, sync offset)
  if (options.restoreAudio) {
    onProgress?.('Restoring audio levels & mute states...');
    for (const inp of snapshot.inputs) {
      if (!inp?.inputName || !existingInputs.has(inp.inputName)) continue;
      let touched = false;
      if (typeof inp.inputMuted === 'boolean') {
        await obs.call('SetInputMute', { inputName: inp.inputName, inputMuted: inp.inputMuted }).then(() => { touched = true; }).catch(() => {});
      }
      if (typeof inp.inputVolumeDb === 'number' && Number.isFinite(inp.inputVolumeDb)) {
        await obs.call('SetInputVolume', { inputName: inp.inputName, inputVolumeDb: inp.inputVolumeDb }).then(() => { touched = true; }).catch(() => {});
      }
      if (inp.monitorType) {
        await obs.call('SetInputAudioMonitorType', { inputName: inp.inputName, monitorType: inp.monitorType }).then(() => { touched = true; }).catch(() => {});
      }
      if (typeof inp.audioSyncOffset === 'number' && Number.isFinite(inp.audioSyncOffset)) {
        await obs.call('SetInputAudioSyncOffset', { inputName: inp.inputName, inputAudioSyncOffset: inp.audioSyncOffset }).then(() => { touched = true; }).catch(() => {});
      }
      if (touched) result.audioSynced++;
    }
  }

  // 7. Restore input filters
  if (options.restoreFilters) {
    onProgress?.('Restoring source filters...');
    for (const inp of snapshot.inputs) {
      if (!inp?.inputName || !existingInputs.has(inp.inputName) || !inp.filters?.length) continue;
      result.filtersSynced += await syncSourceFilters(obs, inp.inputName, inp.filters, result.warnings);
    }
  }

  onProgress?.('OBS restore complete!');
  return result;
}

/**
 * Automatically snapshots OBS via WebSocket and uploads to `/api/obs-backup` ONLY if
 * auto-backup is enabled AND OBS scenes/sources/filters actually changed (or cloud has no backup yet).
 * Designed for near-zero KV & Vercel CPU usage (0 requests when OBS is unchanged).
 */
export async function runAutoObsBackupIfNeeded(
  obs: any,
  settings?: Partial<OverlaySettings> | null,
  options?: { isChangeEvent?: boolean }
): Promise<{ uploaded: boolean; skippedReason?: string }> {
  if (!obs || typeof obs.call !== 'function') {
    return { uploaded: false, skippedReason: 'obs_disconnected' };
  }
  if (settings?.obsAutoBackupEnabled === false) {
    return { uploaded: false, skippedReason: 'disabled' };
  }
  if (activeAutoBackupPromise) {
    return activeAutoBackupPromise;
  }

  const run = async (): Promise<{ uploaded: boolean; skippedReason?: string }> => {
    const now = Date.now();
    const intervalHours =
      typeof settings?.obsAutoBackupIntervalHours === 'number' && Number.isFinite(settings.obsAutoBackupIntervalHours)
        ? Math.max(0, Math.min(168, settings.obsAutoBackupIntervalHours))
        : 24;
    const effectiveCooldownMs =
      intervalHours === 0
        ? MIN_CHANGE_COOLDOWN_MS
        : Math.max(MIN_CHANGE_COOLDOWN_MS, intervalHours * 60 * 60 * 1000);

    const localState = readLocalAutoState();

    // Respect configured backup cadence (zero OBS calls / zero network calls during cooldown)
    if (localState && localState.uploadedAt > 0 && now - localState.uploadedAt < effectiveCooldownMs) {
      return { uploaded: false, skippedReason: 'cooldown' };
    }

    const snapshot = await captureObsSnapshot(obs, 'auto');
    const contentHash = await computeSnapshotHashClient(snapshot);

    // If hash matches last uploaded snapshot, skip network upload completely
    if (localState && localState.hash === contentHash) {
      // Periodically verify the cloud still has at least one backup (e.g. if user cleared cloud history)
      if (now - localState.verifiedAt < CLOUD_VERIFY_TTL_MS) {
        return { uploaded: false, skippedReason: 'unchanged_local' };
      }
      try {
        const metaRes = await fetch('/api/obs-backup?meta=1');
        if (metaRes.ok) {
          const meta = await metaRes.json();
          if (meta?.latestHash === contentHash && Number(meta?.count || 0) > 0) {
            writeLocalAutoState({ ...localState, verifiedAt: now });
            return { uploaded: false, skippedReason: 'unchanged_cloud' };
          }
        }
      } catch {
        return { uploaded: false, skippedReason: 'verify_failed' };
      }
    }

    const res = await fetch('/api/obs-backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot, contentHash, force: false }),
    });

    if (!res.ok) {
      return { uploaded: false, skippedReason: `http_${res.status}` };
    }

    const data = await res.json().catch(() => ({}));
    writeLocalAutoState({
      hash: contentHash,
      uploadedAt: now,
      verifiedAt: now,
    });

    return {
      uploaded: !data?.skipped,
      ...(data?.skipped ? { skippedReason: 'unchanged_server' } : {}),
    };
  };

  activeAutoBackupPromise = run().finally(() => {
    activeAutoBackupPromise = null;
  });
  return activeAutoBackupPromise;
}

export function formatBackupBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

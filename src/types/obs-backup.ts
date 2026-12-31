export interface ObsBackupFilter {
  filterName: string;
  filterKind: string;
  filterEnabled: boolean;
  filterIndex?: number;
  filterSettings: Record<string, any>;
}

export interface ObsBackupInput {
  inputName: string;
  inputKind: string;
  unversionedInputKind?: string;
  inputSettings: Record<string, any>;
  inputMuted?: boolean;
  inputVolumeDb?: number;
  inputVolumeMul?: number;
  monitorType?: string;
  audioSyncOffset?: number;
  filters: ObsBackupFilter[];
}

export interface ObsBackupSceneItem {
  sourceName: string;
  sourceType?: string;
  inputKind?: string | null;
  isGroup?: boolean;
  sceneItemEnabled: boolean;
  sceneItemLocked: boolean;
  sceneItemIndex: number;
  sceneItemBlendMode?: string;
  sceneItemTransform?: Record<string, any>;
  groupItems?: ObsBackupSceneItem[];
}

export interface ObsBackupScene {
  sceneName: string;
  sceneIndex: number;
  items: ObsBackupSceneItem[];
  filters: ObsBackupFilter[];
}

export interface ObsBackupVideoSettings {
  baseWidth: number;
  baseHeight: number;
  outputWidth: number;
  outputHeight: number;
  fpsNumerator: number;
  fpsDenominator: number;
}

export interface ObsBackupStreamService {
  streamServiceType: string;
  service?: string;
  server?: string;
  keyRedacted?: boolean;
  settings?: Record<string, any>;
}

export interface ObsBackupSnapshot {
  version: 1;
  capturedAt: number;
  reason: 'auto' | 'manual' | 'import';
  label?: string;
  obsVersion: string;
  obsWebSocketVersion?: string;
  platform?: string;
  profileName: string;
  profiles?: string[];
  sceneCollectionName: string;
  sceneCollections?: string[];
  currentProgramSceneName?: string;
  currentSceneTransitionName?: string;
  currentSceneTransitionDuration?: number;
  videoSettings?: ObsBackupVideoSettings;
  streamService?: ObsBackupStreamService;
  inputs: ObsBackupInput[];
  scenes: ObsBackupScene[];
}

export interface ObsBackupMetadata {
  id: string;
  createdAt: number;
  reason: 'auto' | 'manual' | 'import';
  label?: string;
  obsVersion: string;
  profileName: string;
  sceneCollectionName: string;
  sceneCount: number;
  inputCount: number;
  filterCount: number;
  contentHash: string;
  sizeBytes: number;
  compressedBytes: number;
}

export interface ObsRestoreOptions {
  restoreScenesAndSources: boolean;
  restoreTransformsAndOrder: boolean;
  restoreAudio: boolean;
  restoreFilters: boolean;
  restoreVideoSettings: boolean;
  restoreTransition: boolean;
}

export const DEFAULT_OBS_RESTORE_OPTIONS: ObsRestoreOptions = {
  restoreScenesAndSources: true,
  restoreTransformsAndOrder: true,
  restoreAudio: true,
  restoreFilters: true,
  restoreVideoSettings: false,
  restoreTransition: true,
};

export interface ObsRestoreResult {
  success: boolean;
  scenesCreated: number;
  scenesUpdated: number;
  inputsCreated: number;
  inputsUpdated: number;
  sceneItemsSynced: number;
  filtersSynced: number;
  audioSynced: number;
  videoRestored: boolean;
  warnings: string[];
}

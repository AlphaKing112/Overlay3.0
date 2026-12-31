"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import { authenticatedFetch } from '@/lib/client-auth';
import {
  captureObsSnapshot,
  computeSnapshotHashClient,
  formatBackupBytes,
  restoreObsSnapshot,
} from '@/lib/obs-backup';
import {
  connectLocalObsWithFallback,
  disconnectObsSafely,
  formatObsError,
} from '@/lib/obs-helper';
import type { OverlaySettings } from '@/types/settings';
import {
  DEFAULT_OBS_RESTORE_OPTIONS,
  type ObsBackupMetadata,
  type ObsBackupSnapshot,
  type ObsRestoreOptions,
  type ObsRestoreResult,
} from '@/types/obs-backup';

interface ObsBackupPanelProps {
  settings: OverlaySettings;
  onSettingsChange: (updates: Partial<OverlaySettings>) => void;
  onToast?: (toast: { type: 'saved' | 'error'; message: string }) => void;
}

function formatRelativeAge(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function extractInterestingUrl(inputSettings?: Record<string, any>): string | null {
  if (!inputSettings || typeof inputSettings !== 'object') return null;
  for (const key of ['url', 'input', 'local_file', 'file']) {
    const val = inputSettings[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function ObsBackupPanel({ settings, onSettingsChange, onToast }: ObsBackupPanelProps) {
  const [backups, setBackups] = useState<ObsBackupMetadata[]>([]);
  const [maxBackups, setMaxBackups] = useState<number>(7);
  const [loadingList, setLoadingList] = useState<boolean>(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [progressMsg, setProgressMsg] = useState<string>('');
  const [statusBanner, setStatusBanner] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
    warnings?: string[];
  } | null>(null);

  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [snapshotCache, setSnapshotCache] = useState<Record<string, ObsBackupSnapshot>>({});
  const [restoreTargetId, setRestoreTargetId] = useState<string | null>(null);
  const [restoreOptions, setRestoreOptions] = useState<ObsRestoreOptions>(DEFAULT_OBS_RESTORE_OPTIONS);
  const [copiedUrlKey, setCopiedUrlKey] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const fetchBackups = useCallback(async (silent = false) => {
    if (!silent) setLoadingList(true);
    try {
      const res = await authenticatedFetch('/api/obs-backup');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (Array.isArray(data.backups)) {
        setBackups(data.backups);
      }
      if (typeof data.maxBackups === 'number') {
        setMaxBackups(data.maxBackups);
      }
    } catch (err: any) {
      if (!silent) {
        setStatusBanner({
          type: 'error',
          message: `Failed to load OBS cloud backups: ${err?.message || 'Network error'}`,
        });
      }
    } finally {
      if (!silent) setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    fetchBackups(false);
  }, [fetchBackups]);

  const loadSnapshotById = useCallback(
    async (id: string): Promise<ObsBackupSnapshot> => {
      if (snapshotCache[id]) return snapshotCache[id];
      const res = await authenticatedFetch(`/api/obs-backup?id=${encodeURIComponent(id)}`);
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData?.error || `HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!data?.snapshot) throw new Error('Backup snapshot payload was empty');
      setSnapshotCache((prev) => ({ ...prev, [id]: data.snapshot }));
      return data.snapshot;
    },
    [snapshotCache]
  );

  const handleManualBackup = async () => {
    if (busyAction) return;
    setBusyAction('backup');
    setStatusBanner(null);
    setProgressMsg('Connecting to local OBS WebSocket...');
    let obs: any = null;
    try {
      const { default: OBSWebSocket } = await import('obs-websocket-js');
      const conn = await connectLocalObsWithFallback(OBSWebSocket, {
        url: settings.obsWebsocketUrl || `ws://127.0.0.1:${settings.obsWebsocketPort || 4455}`,
        port: settings.obsWebsocketPort || 4455,
        password: settings.obsWebsocketPassword || '',
        timeoutMs: 3500,
      });
      obs = conn.obs;

      setProgressMsg('Capturing OBS scenes, sources, filters, audio & video settings...');
      const snapshot = await captureObsSnapshot(obs, 'manual');
      const contentHash = await computeSnapshotHashClient(snapshot);

      setProgressMsg('Compressing and saving snapshot to Overlay 3.0 cloud...');
      const res = await authenticatedFetch('/api/obs-backup', {
        method: 'POST',
        body: JSON.stringify({ snapshot, contentHash, force: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }

      if (Array.isArray(data.backups)) {
        setBackups(data.backups);
      } else {
        await fetchBackups(true);
      }
      if (data.backup?.id) {
        setSnapshotCache((prev) => ({ ...prev, [data.backup.id]: snapshot }));
      }

      const msg = `Backed up "${snapshot.sceneCollectionName}" (${snapshot.scenes.length} scenes, ${snapshot.inputs.length} sources) to cloud!`;
      setStatusBanner({ type: 'success', message: msg });
      onToast?.({ type: 'saved', message: 'OBS backup saved!' });
    } catch (err: any) {
      const detail = formatObsError(err);
      const isConnErr =
        /connect|timeout|refused|unreachable|websocket|closed/i.test(detail);
      setStatusBanner({
        type: 'error',
        message: isConnErr
          ? `Could not reach local OBS WebSocket (${detail}). Open /settings on your OBS PC with OBS running and Tools → WebSocket Server enabled.`
          : `OBS backup failed: ${detail}`,
      });
      onToast?.({ type: 'error', message: 'OBS backup failed' });
    } finally {
      if (obs) await disconnectObsSafely(obs);
      setProgressMsg('');
      setBusyAction(null);
    }
  };

  const handleToggleInspect = async (id: string) => {
    if (inspectedId === id) {
      setInspectedId(null);
      return;
    }
    setBusyAction(`inspect:${id}`);
    try {
      await loadSnapshotById(id);
      setInspectedId(id);
    } catch (err: any) {
      setStatusBanner({ type: 'error', message: `Could not open backup: ${err?.message || 'Error'}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadBackup = async (meta: ObsBackupMetadata) => {
    setBusyAction(`download:${meta.id}`);
    try {
      const snapshot = await loadSnapshotById(meta.id);
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeName = (meta.sceneCollectionName || 'obs').replace(/[^a-z0-9-_]+/gi, '-').toLowerCase();
      const dateStamp = new Date(meta.createdAt).toISOString().slice(0, 10);
      a.href = url;
      a.download = `obs-backup-${safeName}-${dateStamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      onToast?.({ type: 'saved', message: 'OBS backup JSON downloaded!' });
    } catch (err: any) {
      setStatusBanner({ type: 'error', message: `Download failed: ${err?.message || 'Error'}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteBackup = async (meta: ObsBackupMetadata) => {
    if (!window.confirm(`Delete OBS backup "${meta.sceneCollectionName}" from ${new Date(meta.createdAt).toLocaleString()}?`)) {
      return;
    }
    setBusyAction(`delete:${meta.id}`);
    try {
      const res = await authenticatedFetch(`/api/obs-backup?id=${encodeURIComponent(meta.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (Array.isArray(data.backups)) {
        setBackups(data.backups);
      } else {
        setBackups((prev) => prev.filter((b) => b.id !== meta.id));
      }
      if (inspectedId === meta.id) setInspectedId(null);
      if (restoreTargetId === meta.id) setRestoreTargetId(null);
      onToast?.({ type: 'saved', message: 'OBS backup deleted' });
    } catch (err: any) {
      setStatusBanner({ type: 'error', message: `Delete failed: ${err?.message || 'Error'}` });
    } finally {
      setBusyAction(null);
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setBusyAction('import');
    setStatusBanner(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || !Array.isArray(parsed.scenes) || !Array.isArray(parsed.inputs)) {
        throw new Error('File is not a valid Overlay 3.0 OBS backup JSON (missing scenes/inputs).');
      }
      const importedSnapshot: ObsBackupSnapshot = {
        ...parsed,
        version: 1,
        reason: 'import',
        label: parsed.label || file.name.replace(/\.json$/i, '').slice(0, 60),
      };
      const contentHash = await computeSnapshotHashClient(importedSnapshot);

      const res = await authenticatedFetch('/api/obs-backup', {
        method: 'POST',
        body: JSON.stringify({ snapshot: importedSnapshot, contentHash, force: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (Array.isArray(data.backups)) {
        setBackups(data.backups);
      } else {
        await fetchBackups(true);
      }
      if (data.backup?.id) {
        setSnapshotCache((prev) => ({ ...prev, [data.backup.id]: importedSnapshot }));
        setRestoreTargetId(data.backup.id);
      }
      setStatusBanner({
        type: 'success',
        message: `Imported "${importedSnapshot.sceneCollectionName}" (${importedSnapshot.scenes.length} scenes, ${importedSnapshot.inputs.length} sources). Click "Confirm Restore to OBS" below whenever you're ready to push it to OBS.`,
      });
      onToast?.({ type: 'saved', message: 'OBS backup JSON imported!' });
    } catch (err: any) {
      setStatusBanner({ type: 'error', message: `Import failed: ${err?.message || 'Invalid JSON'}` });
      onToast?.({ type: 'error', message: 'Invalid OBS backup file' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmRestore = async (meta: ObsBackupMetadata) => {
    if (busyAction) return;
    setBusyAction(`restore:${meta.id}`);
    setStatusBanner(null);
    setProgressMsg('Loading backup snapshot from cloud...');

    let obs: any = null;
    try {
      const snapshot = await loadSnapshotById(meta.id);
      setProgressMsg('Connecting to local OBS WebSocket...');
      const { default: OBSWebSocket } = await import('obs-websocket-js');
      const conn = await connectLocalObsWithFallback(OBSWebSocket, {
        url: settings.obsWebsocketUrl || `ws://127.0.0.1:${settings.obsWebsocketPort || 4455}`,
        port: settings.obsWebsocketPort || 4455,
        password: settings.obsWebsocketPassword || '',
        timeoutMs: 3500,
      });
      obs = conn.obs;

      const result: ObsRestoreResult = await restoreObsSnapshot(
        obs,
        snapshot,
        restoreOptions,
        (step) => setProgressMsg(step)
      );

      setRestoreTargetId(null);
      const summaryParts = [
        result.scenesCreated > 0 ? `${result.scenesCreated} scenes created` : null,
        result.scenesUpdated > 0 ? `${result.scenesUpdated} scenes synced` : null,
        result.inputsCreated > 0 ? `${result.inputsCreated} sources created` : null,
        result.inputsUpdated > 0 ? `${result.inputsUpdated} sources updated` : null,
        result.filtersSynced > 0 ? `${result.filtersSynced} filters` : null,
        result.audioSynced > 0 ? `${result.audioSynced} audio channels` : null,
        result.videoRestored ? 'video resolution/FPS' : null,
      ].filter(Boolean);

      setStatusBanner({
        type: 'success',
        message: `Restore complete: ${summaryParts.join(' · ') || 'OBS already matched backup'}.`,
        warnings: result.warnings.length > 0 ? result.warnings : undefined,
      });
      onToast?.({ type: 'saved', message: 'OBS settings restored!' });
    } catch (err: any) {
      const detail = formatObsError(err);
      const isConnErr = /connect|timeout|refused|unreachable|websocket|closed/i.test(detail);
      setStatusBanner({
        type: 'error',
        message: isConnErr
          ? `Could not connect to local OBS (${detail}). Open /settings on your OBS PC while OBS is running to restore.`
          : `OBS restore failed: ${detail}`,
      });
      onToast?.({ type: 'error', message: 'OBS restore failed' });
    } finally {
      if (obs) await disconnectObsSafely(obs);
      setProgressMsg('');
      setBusyAction(null);
    }
  };

  const handleCopyUrl = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedUrlKey(key);
      setTimeout(() => setCopiedUrlKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {}
  };

  const autoEnabled = settings.obsAutoBackupEnabled !== false;
  const intervalHours = settings.obsAutoBackupIntervalHours ?? 24;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {/* Top Auto-Backup Settings Card */}
      <div
        style={{
          padding: '14px 16px',
          borderRadius: '10px',
          background: 'rgba(59, 130, 246, 0.08)',
          border: '1px solid rgba(59, 130, 246, 0.28)',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
          }}
        >
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              cursor: 'pointer',
              fontWeight: 600,
              color: '#e2e8f0',
            }}
          >
            <input
              type="checkbox"
              checked={autoEnabled}
              onChange={(e) => onSettingsChange({ obsAutoBackupEnabled: e.target.checked })}
              style={{ width: '18px', height: '18px', accentColor: '#60a5fa', cursor: 'pointer' }}
            />
            <span>Automatic OBS Studio Backups via WebSocket</span>
          </label>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.82em', opacity: 0.78 }}>Backup Frequency:</span>
            <select
              className="input-field"
              value={String(intervalHours)}
              disabled={!autoEnabled}
              onChange={(e) => onSettingsChange({ obsAutoBackupIntervalHours: Number(e.target.value) })}
              style={{ width: 'auto', minWidth: '190px', padding: '6px 10px', fontSize: '0.86em' }}
            >
              <option value="0">On Changes (15m cooldown)</option>
              <option value="6">Every 6 Hours (when changed)</option>
              <option value="24">Daily — 24h (Recommended)</option>
              <option value="168">Weekly — 7 Days (when changed)</option>
            </select>
          </div>
        </div>

        <p style={{ margin: 0, fontSize: '0.82em', opacity: 0.78, lineHeight: 1.45, color: '#cbd5e1' }}>
          Runs quietly whenever OBS Studio is open with your Overlay 3.0 Browser Source (or Low-Bitrate dock).
          Only saves when your OBS scenes, sources, URLs, or filters actually change — <strong>0 KV writes</strong> when
          unchanged, keeping your last <strong>{maxBackups}</strong> compressed cloud restore points.
        </p>

        {/* Action Buttons */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary btn-small"
            onClick={handleManualBackup}
            disabled={Boolean(busyAction)}
            style={{ minHeight: '36px', padding: '7px 14px' }}
          >
            {busyAction === 'backup' ? '⏳ Backing up OBS...' : '📸 Backup OBS Now'}
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => importInputRef.current?.click()}
            disabled={Boolean(busyAction)}
            style={{ minHeight: '36px', padding: '7px 12px' }}
          >
            {busyAction === 'import' ? '⏳ Importing...' : '📤 Import Backup JSON'}
          </button>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />

          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => fetchBackups(false)}
            disabled={loadingList || Boolean(busyAction)}
            style={{ minHeight: '36px', padding: '7px 12px' }}
          >
            🔄 Refresh
          </button>

          <span style={{ fontSize: '0.78em', opacity: 0.65, marginLeft: 'auto' }}>
            {backups.length}/{maxBackups} cloud slots used
          </span>
        </div>
      </div>

      {/* Live Progress Bar */}
      {progressMsg && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            background: 'rgba(139, 92, 246, 0.14)',
            border: '1px solid rgba(139, 92, 246, 0.35)',
            color: '#ddd6fe',
            fontSize: '0.86em',
            fontWeight: 500,
          }}
        >
          ⏳ {progressMsg}
        </div>
      )}

      {/* Status / Warnings Banner */}
      {statusBanner && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: '8px',
            fontSize: '0.85em',
            background:
              statusBanner.type === 'error'
                ? 'rgba(239, 68, 68, 0.14)'
                : statusBanner.type === 'success'
                  ? 'rgba(34, 197, 94, 0.14)'
                  : 'rgba(59, 130, 246, 0.12)',
            border: `1px solid ${
              statusBanner.type === 'error'
                ? 'rgba(239, 68, 68, 0.4)'
                : statusBanner.type === 'success'
                  ? 'rgba(34, 197, 94, 0.4)'
                  : 'rgba(59, 130, 246, 0.35)'
            }`,
            color:
              statusBanner.type === 'error'
                ? '#fca5a5'
                : statusBanner.type === 'success'
                  ? '#86efac'
                  : '#bfdbfe',
          }}
        >
          <div style={{ fontWeight: 600 }}>
            {statusBanner.type === 'error' ? '❌ ' : statusBanner.type === 'success' ? '✅ ' : 'ℹ️ '}
            {statusBanner.message}
          </div>
          {statusBanner.warnings && statusBanner.warnings.length > 0 && (
            <details style={{ marginTop: '8px', color: '#fde68a' }}>
              <summary style={{ cursor: 'pointer', fontSize: '0.92em' }}>
                ⚠️ {statusBanner.warnings.length} restore note(s) — click to view
              </summary>
              <ul style={{ margin: '6px 0 0 18px', padding: 0, fontSize: '0.88em', lineHeight: 1.5 }}>
                {statusBanner.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}

      {/* Backup History List */}
      {loadingList ? (
        <div style={{ padding: '18px', textAlign: 'center', opacity: 0.7, fontSize: '0.9em' }}>
          Loading cloud OBS backups...
        </div>
      ) : backups.length === 0 ? (
        <div
          style={{
            padding: '20px 16px',
            borderRadius: '10px',
            background: 'rgba(255, 255, 255, 0.03)',
            border: '1px dashed rgba(255, 255, 255, 0.16)',
            textAlign: 'center',
            fontSize: '0.88em',
            opacity: 0.85,
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: '4px' }}>No OBS cloud backups saved yet</div>
          <div style={{ opacity: 0.75 }}>
            Click <strong>📸 Backup OBS Now</strong> while OBS is running on your PC, or simply open OBS with Overlay
            3.0 loaded and your first automatic snapshot will appear here within ~15 seconds.
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {backups.map((meta, idx) => {
            const isInspected = inspectedId === meta.id;
            const isRestoringThis = restoreTargetId === meta.id;
            const cachedSnap = snapshotCache[meta.id];
            const badgeStyle =
              meta.reason === 'manual'
                ? { bg: 'rgba(59, 130, 246, 0.2)', border: 'rgba(59, 130, 246, 0.45)', color: '#93c5fd', text: '📸 MANUAL' }
                : meta.reason === 'import'
                  ? { bg: 'rgba(20, 184, 166, 0.2)', border: 'rgba(20, 184, 166, 0.45)', color: '#5eead4', text: '📤 IMPORT' }
                  : { bg: 'rgba(139, 92, 246, 0.2)', border: 'rgba(139, 92, 246, 0.45)', color: '#c4b5fd', text: '⚡ AUTO' };

            return (
              <div
                key={meta.id}
                style={{
                  padding: '12px 14px',
                  borderRadius: '10px',
                  background: idx === 0 ? 'rgba(96, 165, 250, 0.06)' : 'rgba(255, 255, 255, 0.03)',
                  border: idx === 0 ? '1px solid rgba(96, 165, 250, 0.32)' : '1px solid rgba(255, 255, 255, 0.1)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '10px',
                  }}
                >
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span
                        style={{
                          fontSize: '0.72em',
                          fontWeight: 700,
                          padding: '2px 7px',
                          borderRadius: '999px',
                          background: badgeStyle.bg,
                          border: `1px solid ${badgeStyle.border}`,
                          color: badgeStyle.color,
                        }}
                      >
                        {badgeStyle.text}
                      </span>
                      {idx === 0 && (
                        <span
                          style={{
                            fontSize: '0.72em',
                            fontWeight: 700,
                            padding: '2px 7px',
                            borderRadius: '999px',
                            background: 'rgba(34, 197, 94, 0.18)',
                            border: '1px solid rgba(34, 197, 94, 0.4)',
                            color: '#86efac',
                          }}
                        >
                          LATEST
                        </span>
                      )}
                      <strong style={{ fontSize: '0.94em', color: '#f8fafc' }}>
                        {meta.sceneCollectionName || 'Default'}
                      </strong>
                      {meta.label && (
                        <span style={{ fontSize: '0.8em', opacity: 0.72 }}>({meta.label})</span>
                      )}
                    </div>

                    <div style={{ fontSize: '0.8em', opacity: 0.75, display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      <span>🕒 {new Date(meta.createdAt).toLocaleString()} ({formatRelativeAge(meta.createdAt)})</span>
                      <span>• Profile: {meta.profileName}</span>
                      <span>• OBS {meta.obsVersion}</span>
                    </div>

                    <div style={{ fontSize: '0.78em', opacity: 0.72, display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                      <span>🎬 {meta.sceneCount} scenes</span>
                      <span>🧩 {meta.inputCount} sources</span>
                      <span>🎛️ {meta.filterCount} filters</span>
                      <span>📦 {formatBackupBytes(meta.compressedBytes)} gzip ({formatBackupBytes(meta.sizeBytes)} raw)</span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => handleToggleInspect(meta.id)}
                      disabled={Boolean(busyAction)}
                      style={{ padding: '6px 10px', fontSize: '0.82em' }}
                    >
                      {busyAction === `inspect:${meta.id}` ? '⏳' : isInspected ? '▲ Hide' : '👁️ Inspect'}
                    </button>

                    <button
                      type="button"
                      className="btn btn-primary btn-small"
                      onClick={() => setRestoreTargetId(isRestoringThis ? null : meta.id)}
                      disabled={Boolean(busyAction)}
                      style={{ padding: '6px 10px', fontSize: '0.82em' }}
                    >
                      ♻️ Restore to OBS
                    </button>

                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => handleDownloadBackup(meta)}
                      disabled={Boolean(busyAction)}
                      style={{ padding: '6px 10px', fontSize: '0.82em' }}
                      title="Download full backup JSON file"
                    >
                      {busyAction === `download:${meta.id}` ? '⏳' : '📥 JSON'}
                    </button>

                    <button
                      type="button"
                      className="btn btn-danger btn-small"
                      onClick={() => handleDeleteBackup(meta)}
                      disabled={Boolean(busyAction)}
                      style={{ padding: '6px 9px', fontSize: '0.82em' }}
                      title="Delete this cloud snapshot"
                    >
                      🗑️
                    </button>
                  </div>
                </div>

                {/* Inline Restore Confirmation & Options */}
                {isRestoringThis && (
                  <div
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      background: 'rgba(139, 92, 246, 0.1)',
                      border: '1px solid rgba(139, 92, 246, 0.35)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: '0.88em', color: '#e9d5ff' }}>
                      ♻️ Restore &ldquo;{meta.sceneCollectionName}&rdquo; to Local OBS Studio
                    </div>
                    <div style={{ fontSize: '0.78em', opacity: 0.8, color: '#cbd5e1' }}>
                      Safe non-destructive restore: creates missing scenes/sources and restores backed-up URLs,
                      transforms, audio, and filters without deleting extra scenes you added later.
                    </div>

                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                        gap: '6px 14px',
                        fontSize: '0.82em',
                      }}
                    >
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={restoreOptions.restoreScenesAndSources}
                          onChange={(e) =>
                            setRestoreOptions((prev) => ({ ...prev, restoreScenesAndSources: e.target.checked }))
                          }
                        />
                        <span>Scenes, Sources &amp; Browser/RIST URLs</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={restoreOptions.restoreTransformsAndOrder}
                          disabled={!restoreOptions.restoreScenesAndSources}
                          onChange={(e) =>
                            setRestoreOptions((prev) => ({ ...prev, restoreTransformsAndOrder: e.target.checked }))
                          }
                        />
                        <span>Positions, Scales, Crops &amp; Order</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={restoreOptions.restoreAudio}
                          onChange={(e) =>
                            setRestoreOptions((prev) => ({ ...prev, restoreAudio: e.target.checked }))
                          }
                        />
                        <span>Audio Volumes, Mute &amp; Monitor</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={restoreOptions.restoreFilters}
                          onChange={(e) =>
                            setRestoreOptions((prev) => ({ ...prev, restoreFilters: e.target.checked }))
                          }
                        />
                        <span>Source &amp; Scene Filters</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={restoreOptions.restoreTransition}
                          onChange={(e) =>
                            setRestoreOptions((prev) => ({ ...prev, restoreTransition: e.target.checked }))
                          }
                        />
                        <span>Active Scene Transition</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={restoreOptions.restoreVideoSettings}
                          onChange={(e) =>
                            setRestoreOptions((prev) => ({ ...prev, restoreVideoSettings: e.target.checked }))
                          }
                        />
                        <span>Video Resolution &amp; FPS (stop stream first)</span>
                      </label>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-primary btn-small"
                        onClick={() => handleConfirmRestore(meta)}
                        disabled={Boolean(busyAction)}
                        style={{ padding: '7px 14px' }}
                      >
                        {busyAction === `restore:${meta.id}` ? '⏳ Restoring...' : '✅ Confirm Restore to OBS'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={() => setRestoreTargetId(null)}
                        disabled={Boolean(busyAction)}
                        style={{ padding: '7px 12px' }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Inspector (Scenes, Browser/RIST URLs, Filters) */}
                {isInspected && cachedSnap && (
                  <div
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      background: 'rgba(15, 23, 42, 0.65)',
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                      fontSize: '0.82em',
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', opacity: 0.85 }}>
                      {cachedSnap.videoSettings && (
                        <span>
                          🖥️ Video: {cachedSnap.videoSettings.baseWidth}×{cachedSnap.videoSettings.baseHeight} →{' '}
                          {cachedSnap.videoSettings.outputWidth}×{cachedSnap.videoSettings.outputHeight} @{' '}
                          {Math.round(
                            cachedSnap.videoSettings.fpsNumerator / Math.max(1, cachedSnap.videoSettings.fpsDenominator)
                          )}
                          fps
                        </span>
                      )}
                      {cachedSnap.currentSceneTransitionName && (
                        <span>
                          🎞️ Transition: {cachedSnap.currentSceneTransitionName}
                          {cachedSnap.currentSceneTransitionDuration
                            ? ` (${cachedSnap.currentSceneTransitionDuration}ms)`
                            : ''}
                        </span>
                      )}
                      {cachedSnap.streamService?.service && (
                        <span>
                          📡 Service: {cachedSnap.streamService.service}
                          {cachedSnap.streamService.keyRedacted ? ' (stream key redacted)' : ''}
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '340px', overflowY: 'auto' }}>
                      {(() => {
                        const inputLookup = new Map(cachedSnap.inputs.map((i) => [i.inputName, i]));
                        return cachedSnap.scenes.map((sc) => (
                          <div
                            key={sc.sceneName}
                            style={{
                              padding: '8px 10px',
                              borderRadius: '6px',
                              background: 'rgba(255, 255, 255, 0.03)',
                              border: '1px solid rgba(255, 255, 255, 0.07)',
                            }}
                          >
                            <div style={{ fontWeight: 700, color: '#93c5fd', marginBottom: '4px' }}>
                              🎬 {sc.sceneName}{' '}
                              <span style={{ fontWeight: 400, opacity: 0.7 }}>
                                ({sc.items.length} sources{sc.filters.length > 0 ? `, ${sc.filters.length} filters` : ''})
                              </span>
                            </div>
                            {sc.items.length === 0 ? (
                              <div style={{ opacity: 0.55, fontSize: '0.9em' }}>Empty scene</div>
                            ) : (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                                {sc.items.map((item, itemIdx) => {
                                  const inp = inputLookup.get(item.sourceName);
                                  const interestingUrl = extractInterestingUrl(inp?.inputSettings);
                                  const copyKey = `${meta.id}:${sc.sceneName}:${item.sourceName}:${itemIdx}`;
                                  return (
                                    <div
                                      key={copyKey}
                                      style={{
                                        display: 'flex',
                                        flexWrap: 'wrap',
                                        alignItems: 'center',
                                        gap: '6px',
                                        paddingLeft: '8px',
                                      }}
                                    >
                                      <span>{item.sceneItemEnabled ? '👁️' : '🙈'}</span>
                                      <span style={{ fontWeight: 500 }}>{item.sourceName}</span>
                                      {(item.inputKind || inp?.inputKind) && (
                                        <span style={{ opacity: 0.55, fontSize: '0.9em' }}>
                                          ({item.inputKind || inp?.inputKind})
                                        </span>
                                      )}
                                      {inp && inp.filters.length > 0 && (
                                        <span style={{ color: '#c4b5fd', fontSize: '0.88em' }}>
                                          [{inp.filters.length} filter{inp.filters.length === 1 ? '' : 's'}]
                                        </span>
                                      )}
                                      {interestingUrl && (
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-small"
                                          onClick={() => handleCopyUrl(copyKey, interestingUrl)}
                                          style={{
                                            padding: '2px 7px',
                                            fontSize: '0.82em',
                                            minHeight: '22px',
                                            marginLeft: 'auto',
                                          }}
                                          title={interestingUrl}
                                        >
                                          {copiedUrlKey === copyKey ? '✅ Copied' : '📋 Copy URL/Path'}
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ));
                      })()}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Footer Note */}
      <div style={{ fontSize: '0.76em', opacity: 0.65, lineHeight: 1.45 }}>
        <strong>What&apos;s backed up:</strong> All OBS scenes, sources, Browser Source URLs, RIST/Media source URLs,
        positions/scales/crops/z-order, filters, audio levels/mute/monitoring, scene transitions, and video
        resolution/FPS. Stream keys are automatically redacted for safety. Local image/video files on your hard drive
        are stored by file path (not uploaded).
      </div>
    </div>
  );
}

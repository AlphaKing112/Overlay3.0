"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { authenticatedFetch } from '@/lib/client-auth';
import { OverlaySettings, DEFAULT_OVERLAY_SETTINGS, type BitrateSourceMode, type UrlItem, type YoutubeTitleReplacementRule } from '@/types/settings';
import { fetchBitrateStats, isLocalNetworkUrl } from '@/utils/api-utils';
import { DEFAULT_LOCAL_RIST_BRIDGE_URL, CLOUD_RIST_PUSH_URL, isCloudRistPushUrl } from '@/lib/ingest-stats';
import { formatYoutubeTitleFromTwitch, sanitizeYoutubeTitle } from '@/lib/youtube-title-transform';
import type { YoutubeLiveDetectorStatus, YoutubeStreamKeyItem } from '@/lib/youtube-oauth';
import { API_KEYS } from '@/utils/overlay-constants';
import { AdminShell, CollapsibleSection, type AdminNavCategory, type AdminNavSection } from '@/components/AdminShell';
import { OverlayPreviewModal } from '@/components/OverlayPreviewModal';
import { ObsBackupPanel } from '@/components/ObsBackupPanel';
import '@/styles/admin.css';

export default function SettingsConfigPage() {
  const router = useRouter();
  const [settings, setSettings] = useState<OverlaySettings>(DEFAULT_OVERLAY_SETTINGS);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [toast, setToast] = useState<{ type: 'saving' | 'saved' | 'error'; message: string } | null>(null);

  // Auto-dismiss saved/error toast notifications so they can never get stuck
  useEffect(() => {
    if (!toast || toast.type === 'saving') return;
    const timeoutMs = toast.type === 'error' ? 5000 : 3000;
    const timer = setTimeout(() => setToast(null), timeoutMs);
    return () => clearTimeout(timer);
  }, [toast]);
  const [syncStatus, setSyncStatus] = useState<'connected' | 'disconnected' | 'syncing'>('disconnected');
  const [isCheckingSeToken, setIsCheckingSeToken] = useState(false);
  const [seTokenStatus, setSeTokenStatus] = useState<{ success?: boolean; message?: string } | null>(null);
  const [keyTestStates, setKeyTestStates] = useState<
    Record<string, { loading?: boolean; success?: boolean; message?: string }>
  >({});
  const [isTestingAllKeys, setIsTestingAllKeys] = useState(false);
  const [overlayPushKey, setOverlayPushKey] = useState('');
  const [copiedIrlStudioUrl, setCopiedIrlStudioUrl] = useState(false);
  const [ytClientId, setYtClientId] = useState('');
  const [ytClientSecret, setYtClientSecret] = useState('');
  const [ytHasClientSecret, setYtHasClientSecret] = useState(false);
  const [ytRedirectUri, setYtRedirectUri] = useState('');
  const [ytSavingConfig, setYtSavingConfig] = useState(false);
  const [ytSyncingNow, setYtSyncingNow] = useState(false);
  const [ytEndingNow, setYtEndingNow] = useState(false);
  const [ytSchedulingNow, setYtSchedulingNow] = useState(false);
  const [ytDeletingSchedule, setYtDeletingSchedule] = useState(false);
  const [ytUpdatingBroadcast, setYtUpdatingBroadcast] = useState(false);
  const [ytStreamKeys, setYtStreamKeys] = useState<YoutubeStreamKeyItem[]>([]);
  const [ytLoadingStreams, setYtLoadingStreams] = useState(false);
  const [ytActionFeedback, setYtActionFeedback] = useState<{ success?: boolean; message?: string } | null>(null);
  const [ytLiveStatus, setYtLiveStatus] = useState<YoutubeLiveDetectorStatus | null>(null);
  const [ytCheckingStatus, setYtCheckingStatus] = useState(false);
  const [ytPreviewInput, setYtPreviewInput] = useState('');
  const [ytFetchingLiveTitle, setYtFetchingLiveTitle] = useState(false);
  const ytInitialPreviewFetchedRef = useRef(false);
  const [isNavigatingToDashboard, setIsNavigatingToDashboard] = useState(false);
  const [showOverlayPreview, setShowOverlayPreview] = useState(false);
  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [sectionSearch, setSectionSearch] = useState<string>('');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('settings_collapsed_sections');
        if (saved) return JSON.parse(saved);
      } catch {}
    }
    return {};
  });

  const toggleSection = (sectionId: string) => {
    setCollapsedSections((prev) => {
      const next = { ...prev, [sectionId]: !prev[sectionId] };
      try {
        localStorage.setItem('settings_collapsed_sections', JSON.stringify(next));
      } catch {}
      return next;
    });
  };
  const isSectionCollapsed = (sectionId: string) => !!collapsedSections[sectionId];
  const expandAllSections = () => {
    setCollapsedSections({});
    try { localStorage.setItem('settings_collapsed_sections', JSON.stringify({})); } catch {}
  };
  const collapseAllSections = () => {
    const all: Record<string, boolean> = {
      timings: true,
      apikeys: true,
      obsbackup: true,
      youtube: true,
    };
    setCollapsedSections(all);
    try { localStorage.setItem('settings_collapsed_sections', JSON.stringify(all)); } catch {}
  };

  const settingsCategories: AdminNavCategory[] = [
    { id: 'all', label: 'All Settings', icon: '✨' },
    { id: 'timings', label: 'Timings', icon: '⏱️' },
    { id: 'keys', label: 'API Keys', icon: '🔑' },
    { id: 'obsbackup', label: 'OBS Backup', icon: '💾' },
    { id: 'youtube', label: 'YouTube', icon: '📺' },
  ];

  const configuredKeysCount = [
    settings.rtirlPullKey,
    settings.locationIqKey,
    settings.openWeatherKey,
    settings.pulsoidToken,
    settings.belaboxPublisherKey,
    settings.ristStatsUrl,
    settings.streamElementsToken,
  ].filter((k) => Boolean(k && k.trim())).length;

  const settingsSections: AdminNavSection[] = [
    { id: 'timings', title: 'Sync & Debounce', icon: '⏱️', category: 'timings', keywords: 'debounce save delay twitch subs sync weather refresh minimap hide delay interval' },
    { id: 'apikeys', title: 'API Keys & Tokens', icon: '🔑', category: 'keys', badgeText: `${configuredKeysCount}/7`, keywords: 'rtirl locationiq openweathermap pulsoid belabox rist bitrate streamelements twitch' },
    { id: 'obsbackup', title: 'OBS Auto-Backup', icon: '💾', category: 'obsbackup', isActive: settings.obsAutoBackupEnabled !== false, keywords: 'obs backup restore snapshot scenes sources filters browser url websocket export import recovery' },
    { id: 'youtube', title: 'YouTube Live Sync', icon: '📺', category: 'youtube', isActive: Boolean(settings.youtubeTitleSyncEnabled && settings.youtubeConnected), keywords: 'youtube title sync twitch google oauth broadcast live schedule description auto end replace word swap' },
  ];

  const isSectionVisible = (sectionId: string): boolean => {
    const meta = settingsSections.find((s) => s.id === sectionId);
    if (!meta) return true;
    if (activeCategory !== 'all' && meta.category !== activeCategory) return false;
    const q = sectionSearch.trim().toLowerCase();
    if (q) {
      const hay = `${meta.title} ${meta.keywords || ''} ${meta.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  const visibleSectionsCount = settingsSections.filter((s) => isSectionVisible(s.id)).length;

  const jumpToSection = (sectionId: string) => {
    const meta = settingsSections.find((s) => s.id === sectionId);
    if (meta && activeCategory !== 'all' && meta.category !== activeCategory) {
      setActiveCategory('all');
    }
    if (sectionSearch) setSectionSearch('');
    setCollapsedSections((prev) => {
      if (!prev[sectionId]) return prev;
      const next = { ...prev, [sectionId]: false };
      try { localStorage.setItem('settings_collapsed_sections', JSON.stringify(next)); } catch {}
      return next;
    });
    setTimeout(() => {
      const el = document.getElementById(`section-${sectionId}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  const handleGoToDashboard = (e: React.MouseEvent) => {
    e.preventDefault();
    if (isNavigatingToDashboard) return;
    setIsNavigatingToDashboard(true);
    setTimeout(() => {
      router.push('/');
    }, 280);
  };

  // Debounce save ref
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const latestMergedSettingsRef = useRef<OverlaySettings | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Check authentication on load
  useEffect(() => {
    const checkAuth = async () => {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);

        const res = await authenticatedFetch('/api/refresh-session', {
          method: 'POST',
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (res.ok) {
          const data = await res.json();
          if (data.success) {
            setIsAuthenticated(true);
            authenticatedFetch('/api/auth-check')
              .then((r) => (r.ok ? r.json() : null))
              .then((d) => {
                if (d?.overlayKey) setOverlayPushKey(String(d.overlayKey));
              })
              .catch(() => {});
          } else {
            router.push('/login');
          }
        } else {
          router.push('/login');
        }
      } catch (err) {
        console.error('Settings auth check error:', err);
        router.push('/login');
      }
    };
    checkAuth();
  }, [router]);

  // Load existing settings with auto-key detection
  const loadSettings = useCallback(async () => {
    try {
      setSyncStatus('syncing');
      const res = await authenticatedFetch('/api/get-settings');
      if (!res.ok) {
        if (res.status === 401) {
          router.push('/login');
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data) {
        // Auto-populate any keys that are blank from environment variables
        const populatedData: OverlaySettings = {
          ...DEFAULT_OVERLAY_SETTINGS,
          ...data,
          rtirlPullKey: data.rtirlPullKey || API_KEYS.RTIRL || '',
          locationIqKey: data.locationIqKey || API_KEYS.LOCATIONIQ || '',
          openWeatherKey: data.openWeatherKey || API_KEYS.OPENWEATHER || '',
          pulsoidToken: data.pulsoidToken || API_KEYS.PULSOID || '',
          twitchClientId: data.twitchClientId || API_KEYS.TWITCH_CLIENT_ID || 'xjl7wqa2c3pyrb7u1d9wyzp6xlyyiw',
        };

        // If newly detected keys were added, auto-save to cloud
        const hadMissingKeys = !data.rtirlPullKey && !!API_KEYS.RTIRL ||
          !data.locationIqKey && !!API_KEYS.LOCATIONIQ ||
          !data.openWeatherKey && !!API_KEYS.OPENWEATHER ||
          !data.pulsoidToken && !!API_KEYS.PULSOID;

        setSettings(populatedData);
        setSyncStatus('connected');

        if (hadMissingKeys) {
          authenticatedFetch('/api/save-settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(populatedData),
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error('Failed to load settings:', err);
      setSyncStatus('disconnected');
    } finally {
      setIsLoading(false);
    }
  }, [router]);

  const loadYoutubeConfig = useCallback(async () => {
    try {
      const res = await authenticatedFetch('/api/youtube/config');
      if (!res.ok) return;
      const data = await res.json();
      setYtClientId(data.clientId || '');
      setYtHasClientSecret(Boolean(data.hasClientSecret));
      setYtRedirectUri(data.redirectUri || `${window.location.origin}/api/youtube/callback`);
    } catch {}
  }, []);

  const checkYoutubeLiveStatus = useCallback(async (forceRefresh = false) => {
    setYtCheckingStatus(true);
    try {
      const res = await authenticatedFetch(`/api/youtube/status${forceRefresh ? '?refresh=1' : ''}`);
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        const parsed = data as YoutubeLiveDetectorStatus & {
          invalidGrant?: boolean;
          autoScheduledNext?: { broadcastId?: string; title?: string; message?: string };
        };
        setYtLiveStatus(parsed);
        if (parsed.invalidGrant) {
          setSettings((prev) => ({ ...prev, youtubeConnected: false }));
        }
        if (parsed.autoScheduledNext?.broadcastId) {
          const msg = parsed.autoScheduledNext.message || `📅 Auto-scheduled "${parsed.autoScheduledNext.title}"`;
          setSettings((prev) => ({
            ...prev,
            youtubeLastSyncedBroadcastId: parsed.autoScheduledNext?.broadcastId || prev.youtubeLastSyncedBroadcastId,
            youtubeLastSyncedTitle: parsed.autoScheduledNext?.title || prev.youtubeLastSyncedTitle,
            youtubeLastSyncedAt: Date.now(),
            youtubeLastSyncStatus: msg,
          }));
          setYtActionFeedback({ success: true, message: msg });
          setToast({ type: 'saved', message: msg });
          setTimeout(() => setToast(null), 4000);
        }
      }
    } catch {} finally {
      setYtCheckingStatus(false);
    }
  }, []);

  const loadYoutubeStreams = useCallback(async () => {
    setYtLoadingStreams(true);
    try {
      const res = await authenticatedFetch('/api/youtube/streams');
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data?.success && Array.isArray(data.streams)) {
        setYtStreamKeys(data.streams);
      }
    } catch {} finally {
      setYtLoadingStreams(false);
    }
  }, []);

  useEffect(() => {
    if (isAuthenticated) {
      loadSettings();
      loadYoutubeConfig();
    }
  }, [isAuthenticated, loadSettings, loadYoutubeConfig]);

  useEffect(() => {
    if (!isAuthenticated || !settings.youtubeConnected) {
      setYtLiveStatus(null);
      setYtStreamKeys([]);
      return;
    }

    checkYoutubeLiveStatus(false);
    loadYoutubeStreams();
    const interval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        checkYoutubeLiveStatus(false);
      }
    }, 60000);

    return () => clearInterval(interval);
  }, [isAuthenticated, settings.youtubeConnected, checkYoutubeLiveStatus, loadYoutubeStreams]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const ytParam = params.get('youtube');
    const ytErr = params.get('youtube_error');
    if (ytParam === 'connected') {
      setToast({ type: 'saved', message: '📺 YouTube connected! Twitch title changes will now sync automatically.' });
      setYtActionFeedback({ success: true, message: '✅ YouTube channel connected and Auto-Sync enabled!' });
      setTimeout(() => setToast(null), 4000);
      window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    } else if (ytErr) {
      setToast({ type: 'error', message: `YouTube connect error: ${ytErr}` });
      setYtActionFeedback({ success: false, message: `❌ ${ytErr}` });
      setTimeout(() => setToast(null), 6000);
      window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    }
  }, []);

  const handleSaveYoutubeConfig = async () => {
    setYtSavingConfig(true);
    setYtActionFeedback(null);
    try {
      const res = await authenticatedFetch('/api/youtube/config', {
        method: 'POST',
        body: JSON.stringify({
          clientId: ytClientId.trim(),
          clientSecret: ytClientSecret.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setYtActionFeedback({ success: false, message: `❌ ${data.error || 'Failed to save Google OAuth keys'}` });
        return;
      }
      setYtHasClientSecret(true);
      setYtClientSecret('');
      setSettings((prev) => ({ ...prev, youtubeHasClientConfig: true }));
      setYtActionFeedback({
        success: true,
        message: '✅ Google OAuth credentials saved privately! Next, click "Connect YouTube Account".',
      });
    } catch (err) {
      setYtActionFeedback({
        success: false,
        message: `❌ ${err instanceof Error ? err.message : 'Save error'}`,
      });
    } finally {
      setYtSavingConfig(false);
    }
  };

  const handleDisconnectYoutube = async () => {
    if (!confirm('Disconnect your YouTube account from Auto Title Sync?')) return;
    try {
      const res = await authenticatedFetch('/api/youtube/config', {
        method: 'POST',
        body: JSON.stringify({ action: 'disconnect' }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSettings((prev) => ({
          ...prev,
          youtubeConnected: false,
          youtubeChannelId: '',
          youtubeChannelTitle: '',
          youtubeLastSyncStatus: 'Disconnected',
        }));
        setYtActionFeedback({ success: true, message: 'Disconnected YouTube account.' });
      }
    } catch {}
  };

  const handleSyncYoutubeNow = async () => {
    setYtSyncingNow(true);
    setYtActionFeedback(null);
    try {
      const res = await authenticatedFetch('/api/youtube/sync-title', {
        method: 'POST',
        body: JSON.stringify({
          force: true,
          replacements: settings.youtubeTitleReplacements || [],
          titleCaseMode: settings.youtubeTitleCaseMode || 'title_case',
          stripMentionsAndCommands: settings.youtubeStripMentionsAndCommands ?? true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.success) {
        setSettings((prev) => ({
          ...prev,
          youtubeLastSyncedTitle: data.title || prev.youtubeLastSyncedTitle,
          youtubeLastSyncedBroadcastId: data.broadcastId || prev.youtubeLastSyncedBroadcastId,
          youtubeLastSyncedAt: Date.now(),
          youtubeLastSyncStatus: data.message || `Synced "${data.title}"`,
        }));
        setYtActionFeedback({ success: true, message: data.message || `✅ Synced: "${data.title}"` });
        checkYoutubeLiveStatus(true);
      } else {
        const msg = data.message || data.error || 'Sync failed';
        setSettings((prev) => ({
          ...prev,
          youtubeLastSyncStatus: msg,
          youtubeLastSyncedAt: Date.now(),
        }));
        setYtActionFeedback({ success: false, message: msg });
      }
    } catch (err) {
      setYtActionFeedback({
        success: false,
        message: `❌ ${err instanceof Error ? err.message : 'Sync failed'}`,
      });
    } finally {
      setYtSyncingNow(false);
    }
  };

  const handleEndYoutubeStream = async () => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm('End your active YouTube live stream immediately? Once ended on YouTube, this broadcast cannot be restarted.')
    ) {
      return;
    }
    setYtEndingNow(true);
    setYtActionFeedback(null);
    try {
      const res = await authenticatedFetch('/api/youtube/end-stream', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSettings((prev) => ({
          ...prev,
          youtubeLastSyncedBroadcastId: data.scheduledNext?.broadcastId || '',
          youtubeLastSyncedTitle: data.scheduledNext?.title || prev.youtubeLastSyncedTitle,
          youtubeLastSyncedAt: Date.now(),
          youtubeLastSyncStatus: data.message || 'Ended YouTube stream',
        }));
        setYtActionFeedback({ success: true, message: data.message || '🛑 Ended YouTube stream!' });
        setToast({ type: 'saved', message: data.message || 'Ended YouTube live stream!' });
        setTimeout(() => setToast(null), 4000);
        checkYoutubeLiveStatus(true);
      } else {
        const msg = data.error || 'Failed to end YouTube stream';
        setSettings((prev) => ({
          ...prev,
          youtubeLastSyncStatus: msg,
          youtubeLastSyncedAt: Date.now(),
        }));
        setYtActionFeedback({ success: false, message: msg });
      }
    } catch (err) {
      setYtActionFeedback({
        success: false,
        message: `❌ ${err instanceof Error ? err.message : 'End stream failed'}`,
      });
    } finally {
      setYtEndingNow(false);
    }
  };

  const handleScheduleNextYoutubeStream = async () => {
    setYtSchedulingNow(true);
    setYtActionFeedback(null);
    try {
      const res = await authenticatedFetch('/api/youtube/schedule-next', {
        method: 'POST',
        body: JSON.stringify({
          replacements: settings.youtubeTitleReplacements || [],
          titleCaseMode: settings.youtubeTitleCaseMode || 'title_case',
          stripMentionsAndCommands: settings.youtubeStripMentionsAndCommands ?? true,
          privacyStatus: settings.youtubeSchedulePrivacy || 'public',
          latencyPreference: settings.youtubeScheduleLatency || 'low',
          streamId: settings.youtubeScheduleStreamId || undefined,
          description: settings.youtubeScheduleDescription || '',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSettings((prev) => ({
          ...prev,
          youtubeLastSyncedBroadcastId: data.broadcastId || prev.youtubeLastSyncedBroadcastId,
          youtubeLastSyncedTitle: data.title || prev.youtubeLastSyncedTitle,
          youtubeLastSyncedAt: Date.now(),
          youtubeLastSyncStatus: data.message || `Scheduled "${data.title}"`,
        }));
        setYtActionFeedback({ success: true, message: data.message || `📅 Scheduled "${data.title}"` });
        setToast({ type: 'saved', message: data.message || 'Scheduled next YouTube stream!' });
        setTimeout(() => setToast(null), 4000);
        checkYoutubeLiveStatus(true);
      } else {
        const msg = data.error || 'Could not schedule next YouTube stream';
        setYtActionFeedback({ success: false, message: `❌ ${msg}` });
      }
    } catch (err) {
      setYtActionFeedback({
        success: false,
        message: `❌ ${err instanceof Error ? err.message : 'Schedule error'}`,
      });
    } finally {
      setYtSchedulingNow(false);
    }
  };

  const handleDeleteScheduledYoutubeStream = async () => {
    const titleLabel = ytLiveStatus?.title || settings.youtubeLastSyncedTitle || 'this scheduled stream';
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`Delete upcoming scheduled YouTube stream "${titleLabel}" from YouTube Studio?`)
    ) {
      return;
    }
    setYtDeletingSchedule(true);
    setYtActionFeedback(null);
    try {
      const res = await authenticatedFetch('/api/youtube/schedule-next', {
        method: 'DELETE',
        body: JSON.stringify({
          broadcastId: ytLiveStatus?.broadcastId || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSettings((prev) => ({
          ...prev,
          youtubeLastSyncedBroadcastId: '',
          youtubeLastSyncedAt: Date.now(),
          youtubeLastSyncStatus: data.message || 'Deleted scheduled YouTube stream',
        }));
        setYtActionFeedback({ success: true, message: data.message || '🗑️ Deleted scheduled YouTube stream!' });
        setToast({ type: 'saved', message: data.message || 'Deleted scheduled YouTube stream!' });
        setTimeout(() => setToast(null), 4000);
        checkYoutubeLiveStatus(true);
      } else {
        const msg = data.error || 'Could not delete scheduled YouTube stream';
        setYtActionFeedback({ success: false, message: `❌ ${msg}` });
        checkYoutubeLiveStatus(true);
      }
    } catch (err) {
      setYtActionFeedback({
        success: false,
        message: `❌ ${err instanceof Error ? err.message : 'Delete schedule error'}`,
      });
    } finally {
      setYtDeletingSchedule(false);
    }
  };

  const applySettingsToExistingYoutubeBroadcast = async (
    patch: {
      privacyStatus?: 'public' | 'unlisted' | 'private';
      latencyPreference?: 'normal' | 'low' | 'ultraLow';
      description?: string;
    },
    options?: { explicitAction?: boolean }
  ) => {
    if (!settings.youtubeConnected) return;
    // Skip API call when we already know no upcoming or live broadcast exists
    if (!options?.explicitAction && ytLiveStatus && !ytLiveStatus.broadcastId && ytLiveStatus.lifeCycleStatus === 'offline') {
      return;
    }

    setYtUpdatingBroadcast(true);
    try {
      const res = await authenticatedFetch('/api/youtube/schedule-next', {
        method: 'PATCH',
        body: JSON.stringify({
          ...patch,
          broadcastId: ytLiveStatus?.broadcastId || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        if (data.updated) {
          const nextStatusMsg = data.message || 'Updated existing YouTube stream';
          setSettings((prev) => {
            const next = {
              ...prev,
              youtubeLastSyncedAt: Date.now(),
              youtubeLastSyncStatus: nextStatusMsg,
            };
            latestMergedSettingsRef.current = next;
            return next;
          });
          setYtLiveStatus((prev) =>
            prev
              ? {
                  ...prev,
                  privacyStatus: data.privacyStatus || prev.privacyStatus,
                }
              : prev
          );
          setYtActionFeedback({ success: true, message: nextStatusMsg });
          setToast({ type: 'saved', message: nextStatusMsg });
          setTimeout(() => setToast(null), 4000);
          checkYoutubeLiveStatus(true);
        } else if (options?.explicitAction || (Array.isArray(data.skippedFields) && data.skippedFields.length > 0)) {
          const infoMsg = data.message || 'Existing YouTube stream is already up to date.';
          setYtActionFeedback({ success: true, message: infoMsg });
          setToast({ type: 'saved', message: infoMsg });
          setTimeout(() => setToast(null), 3500);
        }
      } else {
        const msg = data.error || 'Could not update existing YouTube stream';
        setYtActionFeedback({ success: false, message: `❌ ${msg}` });
        setToast({ type: 'error', message: msg });
        setTimeout(() => setToast(null), 4500);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Broadcast update error';
      setYtActionFeedback({ success: false, message: `❌ ${msg}` });
      setToast({ type: 'error', message: msg });
      setTimeout(() => setToast(null), 4500);
    } finally {
      setYtUpdatingBroadcast(false);
    }
  };

  // Auto-fill all keys action
  const autoPopulateAllKeys = () => {
    const populated = {
      rtirlPullKey: settings.rtirlPullKey || API_KEYS.RTIRL || '',
      locationIqKey: settings.locationIqKey || API_KEYS.LOCATIONIQ || '',
      openWeatherKey: settings.openWeatherKey || API_KEYS.OPENWEATHER || '',
      pulsoidToken: settings.pulsoidToken || API_KEYS.PULSOID || '',
      twitchClientId: settings.twitchClientId || API_KEYS.TWITCH_CLIENT_ID || 'xjl7wqa2c3pyrb7u1d9wyzp6xlyyiw',
    };
    handleSettingsChange(populated);
    setToast({ type: 'saved', message: '⚡ API Keys auto-populated & saved from environment!' });
    setTimeout(() => setToast(null), 3000);
  };

  const fetchTwitchPreviewTitle = useCallback(async (token?: string, broadcasterId?: string, customClientId?: string) => {
    const t = (token || settings.twitchToken || '').trim();
    const bid = (broadcasterId || settings.twitchBroadcasterId || '').trim();
    const cid = (customClientId || settings.twitchClientId || API_KEYS.TWITCH_CLIENT_ID || '').trim();
    if (!t || !bid || !cid) return;
    setYtFetchingLiveTitle(true);
    try {
      const res = await fetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(bid)}`, {
        headers: { Authorization: `Bearer ${t}`, 'Client-Id': cid },
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const liveTitle = typeof data?.data?.[0]?.title === 'string' ? data.data[0].title : '';
      if (liveTitle) setYtPreviewInput(liveTitle);
    } catch {} finally {
      setYtFetchingLiveTitle(false);
    }
  }, [settings.twitchToken, settings.twitchBroadcasterId, settings.twitchClientId]);

  useEffect(() => {
    if (!ytInitialPreviewFetchedRef.current && settings.twitchToken && settings.twitchBroadcasterId) {
      ytInitialPreviewFetchedRef.current = true;
      fetchTwitchPreviewTitle(settings.twitchToken, settings.twitchBroadcasterId, settings.twitchClientId);
    }
  }, [settings.twitchToken, settings.twitchBroadcasterId, settings.twitchClientId, fetchTwitchPreviewTitle]);

  // Auto-save handler
  const handleSettingsChange = useCallback(async (updates: Partial<OverlaySettings>) => {
    const mergedSettings = { ...settings, ...updates };
    setSettings(mergedSettings);
    latestMergedSettingsRef.current = mergedSettings;

    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        const bc = new BroadcastChannel('overlay_settings_sync');
        bc.postMessage(mergedSettings);
        bc.close();
      } catch {}
    }

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
    }

    const executeSave = async () => {
      const settingsToSave = latestMergedSettingsRef.current || mergedSettings;
      setToast({ type: 'saving', message: 'Saving config settings...' });
      setSyncStatus('syncing');

      try {
        const res = await authenticatedFetch('/api/save-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(settingsToSave),
        });

        if (!res.ok) {
          if (res.status === 401) {
            setToast({ type: 'error', message: 'Session expired. Redirecting to login...' });
            setTimeout(() => router.push('/login'), 1500);
            return;
          }
          throw new Error(`HTTP ${res.status}`);
        }

        if (typeof window !== 'undefined') {
          localStorage.setItem('overlay_settings_backup', JSON.stringify(settingsToSave));
        }
        setToast({ type: 'saved', message: 'Config settings auto-saved!' });
        setSyncStatus('connected');
        setTimeout(() => setToast(null), 2000);
      } catch (error) {
        console.error('Save settings error:', error);
        setToast({ type: 'error', message: `Failed to save: ${error instanceof Error ? error.message : 'Unknown error'}` });
        setSyncStatus('disconnected');
        setTimeout(() => setToast(null), 5000);
      }
    };

    const isInstantSaveKey = updates.obsStreamCommandsEnabled !== undefined || updates.obsTelemetryEnabled !== undefined || updates.obsTelemetryInterval !== undefined || updates.picCommandEnabled !== undefined || updates.picShowOnOverlay !== undefined;

    if (isInstantSaveKey) {
      executeSave();
    } else {
      saveTimeoutRef.current = setTimeout(executeSave, mergedSettings.saveDebounceDelay || 300);
    }
  }, [settings, router]);

  const handlePreviewUrlsChange = useCallback((nextUrls: UrlItem[], commit: boolean) => {
    if (commit) {
      handleSettingsChange({ urls: nextUrls });
      return;
    }
    const base = latestMergedSettingsRef.current || settings;
    const merged = { ...base, urls: nextUrls };
    setSettings(merged);
    latestMergedSettingsRef.current = merged;
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        const bc = new BroadcastChannel('overlay_settings_sync');
        bc.postMessage(merged);
        bc.close();
      } catch {}
    }
  }, [handleSettingsChange, settings]);

  // Verify StreamElements Token
  const handleCheckSeToken = async () => {
    if (!settings.streamElementsToken) {
      setSeTokenStatus({ success: false, message: 'Please enter a StreamElements JWT token first.' });
      return;
    }
    setIsCheckingSeToken(true);
    setSeTokenStatus(null);
    try {
      const res = await fetch('/api/pic-command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'verify_se_token',
          seToken: settings.streamElementsToken
        })
      });
      const data = await res.json();
      if (data.success) {
        setSeTokenStatus({
          success: true,
          message: `✅ Connected to StreamElements channel: "${data.username || data.displayName}" (ID: ${data.channelId})`
        });
      } else {
        setSeTokenStatus({
          success: false,
          message: `❌ ${data.error || 'Token check failed'}`
        });
      }
    } catch (err: any) {
      setSeTokenStatus({ success: false, message: `❌ Error checking token: ${err.message}` });
    } finally {
      setIsCheckingSeToken(false);
    }
  };

  type KeyTestProvider = 'rtirl' | 'locationiq' | 'openweathermap' | 'pulsoid' | 'belabox' | 'rist' | 'twitch';

  const handleTestApiKey = async (provider: KeyTestProvider, value?: string) => {
    setKeyTestStates((prev) => ({
      ...prev,
      [provider]: { loading: true },
    }));
    try {
      // Cloud Push (/api/rist-stats) or Local/LAN RIST URLs are tested directly from this browser
      if (provider === 'rist') {
        const rawUrl = (value || settings.ristStatsUrl || '').trim() || CLOUD_RIST_PUSH_URL;
        if (isCloudRistPushUrl(rawUrl)) {
          const res = await authenticatedFetch('/api/rist-stats');
          const data = await res.json().catch(() => null);
          if (res.ok && data) {
            const isLive = Boolean(data.connected && !data.stale && data.bitrateKbps > 0);
            const rttPart = typeof data.rttMs === 'number' ? `, RTT ${data.rttMs} ms` : '';
            const linksPart = data.activeLinks ? `, ${data.activeLinks} link${data.activeLinks === 1 ? '' : 's'}` : '';
            setKeyTestStates((prev) => ({
              ...prev,
              rist: {
                loading: false,
                success: true,
                message: isLive
                  ? `✅ IRLStudio RIST LIVE: ${Number(data.bitrateKbps).toLocaleString()} kbps${rttPart}${linksPart}`
                  : '✅ Overlay 3.0 RIST Cloud Receiver ready! Paste the IRLStudio Push URL into IRLStudio and go live on RIST.',
              },
            }));
          } else {
            setKeyTestStates((prev) => ({
              ...prev,
              rist: { loading: false, success: false, message: `❌ Could not check /api/rist-stats (HTTP ${res.status})` },
            }));
          }
          return;
        }
        if (isLocalNetworkUrl(rawUrl)) {
          const stats = await fetchBitrateStats(rawUrl, settings.ristStreamName || '', { silent: true, timeoutMs: 3000 });
          if (stats) {
            const rttPart = stats.rttMs !== undefined ? `, RTT ${stats.rttMs} ms` : '';
            const linksPart = stats.activeLinks ? `, ${stats.activeLinks} link${stats.activeLinks === 1 ? '' : 's'}` : '';
            setKeyTestStates((prev) => ({
              ...prev,
              rist: {
                loading: false,
                success: true,
                message: stats.bitrateKbps > 0
                  ? `✅ Connected to local RIST stats! LIVE: ${stats.bitrateKbps.toLocaleString()} kbps${rttPart}${linksPart}`
                  : `✅ Connected to local RIST endpoint (${rawUrl}) — standby / 0 kbps (start streaming to test live bitrate).`,
              },
            }));
          } else {
            setKeyTestStates((prev) => ({
              ...prev,
              rist: {
                loading: false,
                success: false,
                message: `❌ Could not reach ${rawUrl} from this browser. Start start-rist-bridge.bat (or your local RIST stats server) on your OBS PC.`,
              },
            }));
          }
          return;
        }
      }

      const res = await authenticatedFetch('/api/test-api-key', {
        method: 'POST',
        body: JSON.stringify({ provider, value: value ?? '' }),
      });
      const data = await res.json().catch(() => ({}));
      setKeyTestStates((prev) => ({
        ...prev,
        [provider]: {
          loading: false,
          success: Boolean(res.ok && data.success),
          message: data.message || data.error || `HTTP ${res.status}`,
        },
      }));
    } catch (err) {
      setKeyTestStates((prev) => ({
        ...prev,
        [provider]: {
          loading: false,
          success: false,
          message: `❌ Test error: ${err instanceof Error ? err.message : 'Request failed'}`,
        },
      }));
    }
  };

  const handleTestAllApiKeys = async () => {
    setIsTestingAllKeys(true);
    const tasks: Array<Promise<unknown>> = [];
    if ((settings.rtirlPullKey || API_KEYS.RTIRL || '').trim()) {
      tasks.push(handleTestApiKey('rtirl', settings.rtirlPullKey || ''));
    }
    if ((settings.locationIqKey || API_KEYS.LOCATIONIQ || '').trim()) {
      tasks.push(handleTestApiKey('locationiq', settings.locationIqKey || ''));
    }
    if ((settings.openWeatherKey || API_KEYS.OPENWEATHER || '').trim()) {
      tasks.push(handleTestApiKey('openweathermap', settings.openWeatherKey || ''));
    }
    if ((settings.pulsoidToken || API_KEYS.PULSOID || '').trim()) {
      tasks.push(handleTestApiKey('pulsoid', settings.pulsoidToken || ''));
    }
    if ((settings.belaboxPublisherKey || '').trim()) {
      tasks.push(handleTestApiKey('belabox', settings.belaboxPublisherKey || ''));
    }
    if ((settings.ristStatsUrl || '').trim()) {
      tasks.push(handleTestApiKey('rist', settings.ristStatsUrl || ''));
    }
    if ((settings.streamElementsToken || '').trim()) {
      tasks.push(handleCheckSeToken());
    }
    if ((settings.twitchToken || '').trim()) {
      tasks.push(handleTestApiKey('twitch', settings.twitchClientId || ''));
    }
    try {
      await Promise.all(tasks);
      if (tasks.length === 0) {
        setToast({ type: 'error', message: 'No API keys configured to test yet.' });
        setTimeout(() => setToast(null), 2500);
      }
    } finally {
      setIsTestingAllKeys(false);
    }
  };

  const renderKeyTestButton = (provider: KeyTestProvider, value: string | undefined, disabledWhenEmpty = true, label = '🔍 Test Key') => {
    const state = keyTestStates[provider];
    const hasVal = Boolean((value || '').trim());
    const disabled = Boolean(state?.loading || (disabledWhenEmpty && !hasVal));
    return (
      <button
        type="button"
        onClick={() => handleTestApiKey(provider, value)}
        disabled={disabled}
        style={{
          fontSize: '0.78em',
          padding: '2px 8px',
          borderRadius: '4px',
          background: 'rgba(250, 204, 21, 0.15)',
          border: '1px solid rgba(250, 204, 21, 0.4)',
          color: '#facc15',
          cursor: disabled ? 'not-allowed' : 'pointer',
          fontWeight: 'bold',
          opacity: disabled && !state?.loading ? 0.5 : 1,
          whiteSpace: 'nowrap',
        }}
      >
        {state?.loading ? '⏳ Testing...' : label}
      </button>
    );
  };

  const renderKeyTestBanner = (provider: KeyTestProvider) => {
    const state = keyTestStates[provider];
    if (!state || state.loading || !state.message) return null;
    return (
      <div
        style={{
          marginTop: '8px',
          padding: '6px 10px',
          borderRadius: '6px',
          fontSize: '0.82em',
          fontWeight: 'bold',
          background: state.success ? 'rgba(83, 252, 25, 0.15)' : 'rgba(239, 68, 68, 0.15)',
          border: `1px solid ${state.success ? 'rgba(83, 252, 25, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
          color: state.success ? '#53FC19' : '#fca5a5',
        }}
      >
        {state.message}
      </div>
    );
  };

  // Export JSON
  const exportSettingsJson = () => {
    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(settings, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute("href", dataStr);
    downloadAnchor.setAttribute("download", `overlay-config-${new Date().toISOString().slice(0, 10)}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
    setToast({ type: 'saved', message: 'Config exported successfully!' });
    setTimeout(() => setToast(null), 2000);
  };

  // Import JSON
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileReader = new FileReader();
    if (e.target.files && e.target.files[0]) {
      fileReader.readAsText(e.target.files[0], "UTF-8");
      fileReader.onload = (event) => {
        try {
          const parsed = JSON.parse(event.target?.result as string);
          if (parsed && typeof parsed === 'object') {
            handleSettingsChange(parsed);
            setToast({ type: 'saved', message: 'Config imported and saved successfully!' });
            setTimeout(() => setToast(null), 3000);
          }
        } catch {
          setToast({ type: 'error', message: 'Invalid JSON file format.' });
          setTimeout(() => setToast(null), 4000);
        }
      };
    }
  };

  // Reset to Defaults
  const resetToDefaults = () => {
    if (confirm('Are you sure you want to reset all intervals, timers, and config settings to factory defaults?')) {
      handleSettingsChange(DEFAULT_OVERLAY_SETTINGS);
      setToast({ type: 'saved', message: 'Settings reset to factory defaults!' });
      setTimeout(() => setToast(null), 3000);
    }
  };

  if (!isAuthenticated || isLoading) {
    return (
      <div className="admin-page">
        <div className="loading-screen">
          <div className="loading-content">
            <div className="loading-icon">⚙️</div>
            <div className="loading-text">Loading Configuration Settings...</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-page page-enter-animation settings-page">
      {/* Cool Portal Transition Overlay to Dashboard */}
      {isNavigatingToDashboard && (
        <div className="page-transition-portal">
          <div className="portal-laser-bar" />
          <div className="portal-content-loader">
            <span className="portal-gear-large" style={{ animationDirection: 'reverse' }}>🎛️</span>
            <div className="portal-text">Opening Dashboard...</div>
          </div>
        </div>
      )}

      {/* Header */}
      <header className="header">
        <div className="header-content">
          <div className="header-title">
            <span className="title-icon">⚙️</span>
            <h1>Overlay Settings</h1>
            <div className={`sync-status ${syncStatus}`} title={`Database: ${syncStatus}`}>
              {syncStatus === 'connected' && '🟢 Auto-saved'}
              {syncStatus === 'syncing' && '🟡 Saving...'}
              {syncStatus === 'disconnected' && '🔴 Offline'}
            </div>
          </div>
          <div className="header-actions">
            <button
              onClick={handleGoToDashboard}
              className={`btn btn-secondary ${isNavigatingToDashboard ? 'btn-settings-nav navigating' : ''}`}
              style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 'bold', cursor: 'pointer' }}
            >
              ← Dashboard
            </button>
            {settings.twitchToken ? (
              <button
                className="btn"
                style={{ background: 'rgba(145, 70, 255, 0.2)', border: '1px solid #9146FF', color: '#ffffff', display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 'bold' }}
                onClick={() => {
                  if (confirm(`Disconnect from Twitch (@${settings.twitchUsername || 'User'})?`)) {
                    handleSettingsChange({ twitchToken: '', twitchBroadcasterId: '', twitchUsername: '' });
                  }
                }}
                title="Click to Disconnect Twitch"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z" />
                </svg>
                {settings.twitchUsername ? `@${settings.twitchUsername}` : 'Twitch Connected'}
              </button>
            ) : (
              <button
                className="btn"
                style={{ background: '#9146FF', color: 'white', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '6px' }}
                onClick={() => {
                  const clientId = API_KEYS.TWITCH_CLIENT_ID;
                  const redirectUri = window.location.origin + '/twitch-auth';
                  const scope = encodeURIComponent('channel:read:subscriptions moderator:manage:announcements user:write:chat chat:edit chat:read clips:edit channel:manage:clips');
                  const authUrl = `https://id.twitch.tv/oauth2/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=token&scope=${scope}&force_verify=true`;
                  window.location.href = authUrl;
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z" />
                </svg>
                Twitch Login
              </button>
            )}
            <button
              className="btn btn-secondary"
              onClick={() => router.push('/low-bitrate')}
              title="Open Low Bitrate & Automatic Scene Switcher Dashboard (/low-bitrate)"
              style={{ background: 'rgba(245, 158, 11, 0.15)', borderColor: 'rgba(245, 158, 11, 0.35)', color: '#fbbf24', fontWeight: 'bold' }}
            >
              ⚡ Switcher
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setShowOverlayPreview(true)} title="Preview full stream overlay (/overlay)">
              👁️ Preview
            </button>
            <a
              href="/map"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary"
              title="Open full-screen map webpage in new tab (/map)"
              style={{ background: 'rgba(56, 189, 248, 0.15)', borderColor: 'rgba(56, 189, 248, 0.35)', color: '#38bdf8', fontWeight: 'bold' }}
            >
              🗺️ Full Map
            </a>
            <button
              className="btn btn-secondary"
              onClick={async () => {
                try {
                  await fetch('/api/logout', { method: 'GET', credentials: 'include' });
                  router.push('/login');
                } catch {
                  router.push('/login');
                }
              }}
            >
              🚪 Logout
            </button>
          </div>
        </div>
      </header>

      {/* Toast Notification */}
      {toast && (
        <div
          className={`toast toast-${toast.type}`}
          onClick={() => setToast(null)}
          style={{ cursor: 'pointer' }}
          title="Click to dismiss"
        >
          <div className="toast-content">
            <span className="toast-icon">
              {toast.type === 'saving' && '⏳'}
              {toast.type === 'saved' && '✅'}
              {toast.type === 'error' && '❌'}
            </span>
            <span className="toast-message">{toast.message}</span>
          </div>
        </div>
      )}

      {/* Main Container */}
      <main className="main-content">
        <AdminShell
          categories={settingsCategories}
          sections={settingsSections}
          activeCategory={activeCategory}
          onSelectCategory={setActiveCategory}
          searchQuery={sectionSearch}
          onSearchChange={setSectionSearch}
          onExpandAll={expandAllSections}
          onCollapseAll={collapseAllSections}
          onJumpToSection={jumpToSection}
          visibleCount={visibleSectionsCount}
          overviewBanner={
            <div className="admin-overview-card">
              <div className="admin-overview-top">
                <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                  <h3 style={{ margin: '0 0 4px 0', fontSize: '1.05em', color: '#60a5fa' }}>
                    💡 Real-time Auto-Save &amp; Config Backup
                  </h3>
                  <p style={{ margin: 0, fontSize: '0.83em', opacity: 0.78, color: '#cbd5e1' }}>
                    Any timer, API key, or YouTube setting saves straight to the cloud database and syncs live to OBS.
                  </p>
                </div>
                <div className="admin-overview-actions">
                  <button className="btn btn-secondary btn-small" onClick={exportSettingsJson} style={{ padding: '8px 12px', minHeight: '38px' }} title="Export current settings to JSON">
                    📥 Export JSON
                  </button>
                  <button className="btn btn-secondary btn-small" onClick={() => fileInputRef.current?.click()} style={{ padding: '8px 12px', minHeight: '38px' }} title="Import settings from JSON">
                    📤 Import JSON
                  </button>
                  <input
                    type="file"
                    ref={fileInputRef}
                    style={{ display: 'none' }}
                    accept=".json"
                    onChange={handleFileUpload}
                  />
                  <button className="btn btn-danger btn-small" onClick={resetToDefaults} style={{ padding: '8px 12px', minHeight: '38px' }}>
                    🔄 Reset Defaults
                  </button>
                </div>
              </div>
            </div>
          }
          emptyState={
            <div className="settings-section" style={{ textAlign: 'center', padding: '2.5rem 1.25rem' }}>
              <div style={{ fontSize: '2rem', marginBottom: '8px' }}>🔍</div>
              <div style={{ fontSize: '1.05rem', fontWeight: 600, marginBottom: '6px' }}>No matching settings sections</div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setActiveCategory('all');
                  setSectionSearch('');
                }}
              >
                Show All Settings
              </button>
            </div>
          }
        >
        <div className="settings-container">

          {/* Section 1: Active Sync & Debounce Timings */}
          <CollapsibleSection
            id="timings"
            title="Sync & Debounce Timings"
            icon="⏱️"
            hidden={!isSectionVisible('timings')}
            isCollapsed={isSectionCollapsed('timings')}
            onToggle={() => toggleSection('timings')}
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: '20px' }}>
              <div className="setting-group">
                <label className="input-label" style={{ fontWeight: 'bold' }}>
                  Auto-Save Debounce Delay: <span style={{ color: '#60a5fa' }}>{settings.saveDebounceDelay ?? 300} ms</span>
                </label>
                <input
                  type="range"
                  min="50"
                  max="2000"
                  step="50"
                  value={settings.saveDebounceDelay ?? 300}
                  onChange={(e) => handleSettingsChange({ saveDebounceDelay: parseInt(e.target.value) })}
                  className="slider"
                  style={{ width: '100%', marginTop: '8px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  How long to wait after typing before automatically committing changes to the cloud. (Default: 300ms)
                </span>
              </div>

              <div className="setting-group">
                <label className="input-label" style={{ fontWeight: 'bold' }}>
                  Twitch Subscriptions Sync Interval: <span style={{ color: '#a855f7' }}>{settings.twitchSyncInterval ?? 60} seconds</span>
                </label>
                <input
                  type="range"
                  min="15"
                  max="300"
                  step="15"
                  value={settings.twitchSyncInterval ?? 60}
                  onChange={(e) => handleSettingsChange({ twitchSyncInterval: parseInt(e.target.value) })}
                  className="slider"
                  style={{ width: '100%', marginTop: '8px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  How often the overlay queries Twitch Helix API for latest sub points. (Default: 60s)
                </span>
              </div>

              <div className="setting-group">
                <label className="input-label" style={{ fontWeight: 'bold' }}>
                  Weather Update Interval: <span style={{ color: '#38bdf8' }}>{settings.weatherUpdateInterval ?? 5} min</span>
                </label>
                <input
                  type="range"
                  min="1"
                  max="30"
                  step="1"
                  value={settings.weatherUpdateInterval ?? 5}
                  onChange={(e) => handleSettingsChange({ weatherUpdateInterval: parseInt(e.target.value) })}
                  className="slider"
                  style={{ width: '100%', marginTop: '8px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  How often live weather &amp; temperature refresh from OpenWeatherMap on the overlay. (Default: 5 min)
                </span>
              </div>

              <div className="setting-group">
                <label className="input-label" style={{ fontWeight: 'bold' }}>
                  Minimap Hide Delay on Stop: <span style={{ color: '#fbbf24' }}>{settings.minimapHideDelay ?? 60} seconds</span>
                </label>
                <input
                  type="range"
                  min="5"
                  max="180"
                  step="5"
                  value={settings.minimapHideDelay ?? 60}
                  onChange={(e) => handleSettingsChange({ minimapHideDelay: parseInt(e.target.value) })}
                  className="slider"
                  style={{ width: '100%', marginTop: '8px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  Delay before auto movement minimap hides after stopping or losing GPS signal. (Default: 60s)
                </span>
              </div>
            </div>
          </CollapsibleSection>

          {/* Section 2: API Keys & Integration Overrides */}
          <CollapsibleSection
            id="apikeys"
            title="API Keys & Integration Overrides"
            icon="🔑"
            badge={
              <span style={{ fontSize: '0.78em', padding: '2px 8px', borderRadius: '999px', background: 'rgba(168, 85, 247, 0.18)', color: '#e9d5ff', border: '1px solid rgba(168, 85, 247, 0.35)' }}>
                {configuredKeysCount}/6 Set
              </span>
            }
            headerRight={
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={handleTestAllApiKeys}
                  disabled={isTestingAllKeys}
                  style={{ background: 'rgba(250, 204, 21, 0.14)', border: '1px solid rgba(250, 204, 21, 0.45)', color: '#facc15', fontWeight: 'bold', padding: '6px 12px', minHeight: '36px' }}
                  title="Test all configured API keys and tokens at once"
                >
                  {isTestingAllKeys ? '⏳ Testing...' : '🔍 Test All Keys'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={autoPopulateAllKeys}
                  style={{ background: 'rgba(168, 85, 247, 0.2)', border: '1px solid #a855f7', color: '#e9d5ff', fontWeight: 'bold', padding: '6px 12px', minHeight: '36px' }}
                  title="Auto-detect API keys from environment and save"
                >
                  ⚡ Auto-Detect Keys
                </button>
              </div>
            }
            hidden={!isSectionVisible('apikeys')}
            isCollapsed={isSectionCollapsed('apikeys')}
            onToggle={() => toggleSection('apikeys')}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <label className="input-label" style={{ fontWeight: 'bold', margin: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span>RealtimeIRL Pull Key (GPS Tracking)</span>
                    {API_KEYS.RTIRL && <span style={{ fontSize: '0.8em', color: '#4ade80' }}>⚡ Key detected</span>}
                  </label>
                  {renderKeyTestButton('rtirl', settings.rtirlPullKey || API_KEYS.RTIRL)}
                </div>
                <input
                  type="password"
                  placeholder="Paste RTIRL Pull Key..."
                  className="text-input"
                  value={settings.rtirlPullKey || ''}
                  onChange={(e) => handleSettingsChange({ rtirlPullKey: e.target.value })}
                  style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  RealtimeIRL pull key for GPS tracking. Overrides NEXT_PUBLIC_RTIRL_PULL_KEY directly in cloud database.
                </span>
                {renderKeyTestBanner('rtirl')}
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <label className="input-label" style={{ fontWeight: 'bold', margin: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span>LocationIQ API Key (Reverse Geocoding)</span>
                    {API_KEYS.LOCATIONIQ && <span style={{ fontSize: '0.8em', color: '#4ade80' }}>⚡ Key detected</span>}
                  </label>
                  {renderKeyTestButton('locationiq', settings.locationIqKey || API_KEYS.LOCATIONIQ)}
                </div>
                <input
                  type="password"
                  placeholder="Paste LocationIQ API Key..."
                  className="text-input"
                  value={settings.locationIqKey || ''}
                  onChange={(e) => handleSettingsChange({ locationIqKey: e.target.value })}
                  style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  Used to convert GPS coordinates to city, street, and neighbourhood names.
                </span>
                {renderKeyTestBanner('locationiq')}
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <label className="input-label" style={{ fontWeight: 'bold', margin: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span>OpenWeatherMap API Key (Weather & Timezones)</span>
                    {API_KEYS.OPENWEATHER && <span style={{ fontSize: '0.8em', color: '#4ade80' }}>⚡ Key detected</span>}
                  </label>
                  {renderKeyTestButton('openweathermap', settings.openWeatherKey || API_KEYS.OPENWEATHER)}
                </div>
                <input
                  type="password"
                  placeholder="Paste OpenWeatherMap API Key..."
                  className="text-input"
                  value={settings.openWeatherKey || ''}
                  onChange={(e) => handleSettingsChange({ openWeatherKey: e.target.value })}
                  style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  Used to retrieve live weather conditions, temperatures, and local timezone.
                </span>
                {renderKeyTestBanner('openweathermap')}
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <label className="input-label" style={{ fontWeight: 'bold', margin: 0, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span>Pulsoid Token (Heart Rate Monitor)</span>
                    {API_KEYS.PULSOID && <span style={{ fontSize: '0.8em', color: '#4ade80' }}>⚡ Key detected</span>}
                  </label>
                  {renderKeyTestButton('pulsoid', settings.pulsoidToken || API_KEYS.PULSOID, true, '🔍 Test Token')}
                </div>
                <input
                  type="password"
                  placeholder="Paste Pulsoid Token..."
                  className="text-input"
                  value={settings.pulsoidToken || ''}
                  onChange={(e) => handleSettingsChange({ pulsoidToken: e.target.value })}
                  style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  Live heart rate monitor integration from Pulsoid.
                </span>
                {renderKeyTestBanner('pulsoid')}
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <label className="input-label" style={{ fontWeight: 'bold', margin: 0 }}>📡 Belabox Publisher Key</label>
                  {renderKeyTestButton('belabox', settings.belaboxPublisherKey)}
                </div>
                <input
                  type="password"
                  placeholder="Enter your Belabox publisher key..."
                  className="text-input"
                  value={settings.belaboxPublisherKey || ''}
                  onChange={(e) => handleSettingsChange({ belaboxPublisherKey: e.target.value })}
                  style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  Automatically fetches live bitrate stats from https://stats.srt.belabox.net.
                </span>
                {renderKeyTestBanner('belabox')}
              </div>

              <div style={{
                padding: '14px',
                borderRadius: '10px',
                background: 'rgba(168, 85, 247, 0.07)',
                border: '1px solid rgba(168, 85, 247, 0.28)',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <label className="input-label" style={{ fontWeight: 'bold', margin: 0, color: '#e9d5ff' }}>
                    🟣 RIST Ingest &amp; Bitrate Source
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      onClick={() => handleSettingsChange({ ristStatsUrl: CLOUD_RIST_PUSH_URL })}
                      style={{
                        fontSize: '0.75em',
                        padding: '2px 8px',
                        borderRadius: '4px',
                        background: 'rgba(34, 197, 94, 0.16)',
                        border: '1px solid rgba(34, 197, 94, 0.45)',
                        color: '#86efac',
                        cursor: 'pointer',
                        fontWeight: 700,
                      }}
                    >
                      📱 Use IRLStudio App Push
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        let key = overlayPushKey;
                        if (!key) {
                          try {
                            const r = await authenticatedFetch('/api/auth-check');
                            const d = r.ok ? await r.json().catch(() => null) : null;
                            if (d?.overlayKey) {
                              key = String(d.overlayKey);
                              setOverlayPushKey(key);
                            }
                          } catch {}
                        }
                        if (key && typeof navigator !== 'undefined' && navigator.clipboard) {
                          navigator.clipboard.writeText(key).then(() => {
                            setCopiedIrlStudioUrl(true);
                            setTimeout(() => setCopiedIrlStudioUrl(false), 2500);
                          }).catch(() => {});
                        }
                      }}
                      style={{
                        fontSize: '0.75em',
                        padding: '2px 8px',
                        borderRadius: '4px',
                        background: 'rgba(56, 189, 248, 0.16)',
                        border: '1px solid rgba(56, 189, 248, 0.45)',
                        color: '#7dd3fc',
                        cursor: 'pointer',
                        fontWeight: 700,
                      }}
                    >
                      {copiedIrlStudioUrl ? '✅ Copied Key!' : '🔑 Copy Overlay Key'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSettingsChange({ ristStatsUrl: DEFAULT_LOCAL_RIST_BRIDGE_URL })}
                      style={{
                        fontSize: '0.75em',
                        padding: '2px 8px',
                        borderRadius: '4px',
                        background: 'rgba(168, 85, 247, 0.18)',
                        border: '1px solid rgba(168, 85, 247, 0.45)',
                        color: '#d8b4fe',
                        cursor: 'pointer',
                        fontWeight: 700,
                      }}
                    >
                      ⚡ Local Bridge
                    </button>
                    {renderKeyTestButton('rist', settings.ristStatsUrl || CLOUD_RIST_PUSH_URL, false, '🔍 Test RIST')}
                  </div>
                </div>

                {/* Ingest Mode Selector */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px' }}>
                  {([
                    { value: 'auto', label: '⚡ Auto (Belabox + RIST)' },
                    { value: 'belabox', label: '📡 Belabox (SRT) Only' },
                    { value: 'rist', label: '🟣 RIST Only' },
                  ] as Array<{ value: BitrateSourceMode; label: string }>).map((opt) => {
                    const active = (settings.bitrateSourceMode || 'auto') === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => handleSettingsChange({ bitrateSourceMode: opt.value })}
                        style={{
                          padding: '7px 8px',
                          borderRadius: '7px',
                          border: active ? '1px solid #a855f7' : '1px solid rgba(255,255,255,0.12)',
                          background: active ? 'rgba(168, 85, 247, 0.24)' : 'rgba(255,255,255,0.04)',
                          color: '#fff',
                          fontSize: '0.78rem',
                          fontWeight: active ? 700 : 500,
                          cursor: 'pointer',
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div>
                  <label className="input-label" style={{ fontSize: '0.82em', margin: '0 0 4px', display: 'block' }}>
                    RIST Stats URL (Local IP, Local Bridge, librist /metrics, or NOALBS)
                  </label>
                  <input
                    type="text"
                    placeholder="http://127.0.0.1:4849/stats  or  http://192.168.1.50:8080/stats"
                    className="text-input"
                    value={settings.ristStatsUrl || ''}
                    onChange={(e) => handleSettingsChange({ ristStatsUrl: e.target.value })}
                    style={{ width: '100%', fontFamily: 'monospace' }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                  <div>
                    <label className="input-label" style={{ fontSize: '0.78em', opacity: 0.8, margin: '0 0 4px', display: 'block' }}>
                      RIST Stream / CNAME Filter (optional)
                    </label>
                    <input
                      type="text"
                      placeholder="Leave blank for first active feed"
                      className="text-input"
                      value={settings.ristStreamName || ''}
                      onChange={(e) => handleSettingsChange({ ristStreamName: e.target.value })}
                      style={{ width: '100%', fontSize: '0.85em' }}
                    />
                  </div>
                  <div>
                    <label className="input-label" style={{ fontSize: '0.78em', opacity: 0.8, margin: '0 0 4px', display: 'block' }}>
                      OBS RIST Source Name (optional, for !fix)
                    </label>
                    <input
                      type="text"
                      placeholder="Auto-detects rist:// Media Sources"
                      className="text-input"
                      value={settings.ristObsSourceName || ''}
                      onChange={(e) => handleSettingsChange({ ristObsSourceName: e.target.value })}
                      style={{ width: '100%', fontSize: '0.85em' }}
                    />
                  </div>
                </div>

                <div style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '12px',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  background: 'rgba(255, 255, 255, 0.03)',
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                }}>
                  <div>
                    <div style={{ fontSize: '0.82em', fontWeight: 700, color: '#e9d5ff' }}>
                      🔀 NOALBS Multipath Bonding Mode (Traffic-Weighted RTT)
                    </div>
                    <div style={{ fontSize: '0.73em', opacity: 0.72, marginTop: '2px' }}>
                      Uses flow payload bitrate, ignores dead peers, and weights RTT by link traffic so an idle/weak backup link won&apos;t trigger a false scene switch.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.ristMultipath ?? true}
                    onChange={(e) => handleSettingsChange({ ristMultipath: e.target.checked })}
                    style={{ width: '18px', height: '18px', accentColor: '#a855f7', cursor: 'pointer', flexShrink: 0 }}
                  />
                </div>

                <span style={{ fontSize: '0.75em', opacity: 0.72, lineHeight: 1.45, display: 'block' }}>
                  <strong>Zero PC Scripts (IRLStudio App):</strong> Click <strong>🔑 Copy Overlay Key</strong> above and paste it into <strong>IRLStudio → Stream Settings → Overlay 3.0 RIST Telemetry</strong>. Keep OBS at <code>rist://@0.0.0.0:4050?buffer=300</code> — bitrate, RTT, low-bitrate text, and OBS auto scene switching work automatically!
                </span>
                {renderKeyTestBanner('rist')}
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <label className="input-label" style={{ fontWeight: 'bold' }}>💰 StreamElements JWT Token</label>
                  <button
                    type="button"
                    onClick={handleCheckSeToken}
                    disabled={isCheckingSeToken || !settings.streamElementsToken}
                    style={{
                      fontSize: '0.78em',
                      padding: '2px 8px',
                      borderRadius: '4px',
                      background: 'rgba(250, 204, 21, 0.15)',
                      border: '1px solid rgba(250, 204, 21, 0.4)',
                      color: '#facc15',
                      cursor: (isCheckingSeToken || !settings.streamElementsToken) ? 'not-allowed' : 'pointer',
                      fontWeight: 'bold'
                    }}
                  >
                    {isCheckingSeToken ? '⏳ Verifying...' : '🔍 Test Token'}
                  </button>
                </div>
                <input
                  type="password"
                  placeholder="Paste StreamElements JWT token (starts with eyJ...)..."
                  className="text-input"
                  value={settings.streamElementsToken || ''}
                  onChange={(e) => handleSettingsChange({ 
                    streamElementsToken: e.target.value,
                    streamElementsEnabled: !!e.target.value.trim()
                  })}
                  style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                />
                <span style={{ fontSize: '0.75em', opacity: 0.6, marginTop: '4px', display: 'block' }}>
                  Found in StreamElements Dashboard under Account Settings &gt; Channel Settings &gt; JWT Token (click &quot;Show secrets&quot;).
                </span>
                {seTokenStatus && (
                  <div style={{
                    marginTop: '8px',
                    padding: '6px 10px',
                    borderRadius: '6px',
                    fontSize: '0.82em',
                    fontWeight: 'bold',
                    background: seTokenStatus.success ? 'rgba(83, 252, 25, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                    border: `1px solid ${seTokenStatus.success ? 'rgba(83, 252, 25, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
                    color: seTokenStatus.success ? '#53FC19' : '#ef4444'
                  }}>
                    {seTokenStatus.message}
                  </div>
                )}
              </div>

              <div
                style={{
                  background: 'rgba(145, 70, 255, 0.06)',
                  border: '1px solid rgba(145, 70, 255, 0.25)',
                  borderRadius: '10px',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 'bold', fontSize: '0.9em' }}>🟣 Twitch Connection</span>
                    <span style={{ fontSize: '0.78em', fontWeight: 700, color: settings.twitchToken ? '#4ade80' : '#94a3b8' }}>
                      {settings.twitchToken ? `✓ Logged in${settings.twitchUsername ? ` as @${settings.twitchUsername}` : ''}` : 'Not logged in'}
                    </span>
                  </div>
                  {renderKeyTestButton('twitch', settings.twitchClientId, false, '🔍 Test Twitch Token')}
                </div>
                <span style={{ fontSize: '0.75em', opacity: 0.72 }}>
                  Logging in via <strong>Twitch Login</strong> automatically handles your Client ID — no manual Client ID override is needed.
                </span>
                {renderKeyTestBanner('twitch')}
                <details style={{ marginTop: '2px' }}>
                  <summary style={{ fontSize: '0.76em', opacity: 0.7, cursor: 'pointer', userSelect: 'none' }}>
                    ⚙️ Advanced: Custom Twitch Client ID Override (only if pasting a token from your own Twitch app)
                  </summary>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      placeholder="Twitch Client ID..."
                      className="text-input"
                      value={settings.twitchClientId || ''}
                      onChange={(e) => handleSettingsChange({ twitchClientId: e.target.value })}
                      style={{ flex: '1 1 220px', fontFamily: 'monospace', margin: 0 }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => handleSettingsChange({ twitchClientId: API_KEYS.TWITCH_CLIENT_ID || 'xjl7wqa2c3pyrb7u1d9wyzp6xlyyiw' })}
                    >
                      ↺ Reset Default
                    </button>
                  </div>
                </details>
              </div>

            </div>
          </CollapsibleSection>

          {/* Section 5B: Automatic Twitch -> YouTube Title Sync */}
          <CollapsibleSection
            id="youtube"
            title="YouTube Live Title Auto-Sync (From Twitch)"
            icon="📺"
            style={{ borderLeft: '4px solid #ff0033' }}
            badge={
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span
                  style={{
                    fontSize: '0.78em',
                    color: settings.youtubeConnected && settings.youtubeTitleSyncEnabled ? '#4ade80' : '#f87171',
                    fontWeight: 'bold',
                  }}
                >
                  {settings.youtubeConnected
                    ? (settings.youtubeTitleSyncEnabled ? `SYNC ON • ${settings.youtubeChannelTitle || 'YouTube'}` : `CONNECTED (PAUSED)`)
                    : 'NOT CONNECTED'}
                </span>
                {settings.youtubeConnected && ytLiveStatus && (
                  <span
                    className={`yt-live-pill ${
                      ytLiveStatus.isLive
                        ? 'is-live'
                        : ytLiveStatus.isStartingOrTesting
                        ? 'is-testing'
                        : ytLiveStatus.lifeCycleStatus === 'ready' || ytLiveStatus.lifeCycleStatus === 'created'
                        ? 'is-ready'
                        : 'is-offline'
                    }`}
                  >
                    <span className="yt-live-dot" style={{ background: ytLiveStatus.isLive ? undefined : ytLiveStatus.isStartingOrTesting ? '#fbbf24' : ytLiveStatus.lifeCycleStatus === 'ready' || ytLiveStatus.lifeCycleStatus === 'created' ? '#38bdf8' : '#64748b' }} />
                    {ytLiveStatus.isLive
                      ? `YT LIVE${typeof ytLiveStatus.concurrentViewers === 'number' ? ` • ${ytLiveStatus.concurrentViewers} watching` : ''}`
                      : ytLiveStatus.isStartingOrTesting
                      ? 'YT TESTING'
                      : ytLiveStatus.lifeCycleStatus === 'ready' || ytLiveStatus.lifeCycleStatus === 'created'
                      ? 'YT SCHEDULED'
                      : 'YT OFFLINE'}
                  </span>
                )}
              </div>
            }
            headerRight={
              <label className="toggle-switch" title="Automatically mirror Twitch stream title changes to your active/upcoming YouTube stream">
                <input
                  type="checkbox"
                  checked={settings.youtubeTitleSyncEnabled ?? false}
                  onChange={(e) => handleSettingsChange({ youtubeTitleSyncEnabled: e.target.checked })}
                />
                <span className="toggle-slider"></span>
              </label>
            }
            hidden={!isSectionVisible('youtube')}
            isCollapsed={isSectionCollapsed('youtube')}
            onToggle={() => toggleSection('youtube')}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <p className="card-description" style={{ margin: 0 }}>
                Whenever you change your Twitch title (via Twitch Dashboard, Stream Manager, mobile app, or chat bot) or go live in OBS, your overlay automatically detects the change via Twitch EventSub and updates your active or scheduled YouTube broadcast title (keeping your description &amp; tags intact).
              </p>

              {/* Setup Guide */}
              <div
                style={{
                  background: 'rgba(255, 0, 51, 0.06)',
                  border: '1px solid rgba(255, 0, 51, 0.25)',
                  borderRadius: '10px',
                  padding: '12px 14px',
                  fontSize: '0.82em',
                  lineHeight: 1.55,
                  color: '#e2e8f0',
                }}
              >
                <div style={{ fontWeight: 700, color: '#fca5a5', marginBottom: '6px' }}>
                  🔧 One-Time Free Google Setup (~2 minutes):
                </div>
                <ol style={{ margin: '0 0 10px 18px', padding: 0 }}>
                  <li>Open <strong>console.cloud.google.com</strong> → create/pick a project → enable <strong>YouTube Data API v3</strong>.</li>
                  <li>Under <strong>OAuth consent screen / Audience</strong>, set Publishing Status to <strong>In Production</strong> (prevents 7-day token expiration) — no Google review needed for your own personal account.</li>
                  <li>Create Credentials → <strong>OAuth Client ID</strong> → <strong>Web application</strong> → add this exact <strong>Authorized Redirect URI</strong>:</li>
                </ol>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    readOnly
                    value={ytRedirectUri || (typeof window !== 'undefined' ? `${window.location.origin}/api/youtube/callback` : '/api/youtube/callback')}
                    onClick={(e) => (e.target as HTMLInputElement).select()}
                    style={{
                      flex: '1 1 240px',
                      background: 'rgba(0, 0, 0, 0.45)',
                      border: '1px solid rgba(255, 255, 255, 0.16)',
                      borderRadius: '6px',
                      color: '#fca5a5',
                      fontFamily: 'monospace',
                      fontSize: '0.9em',
                      padding: '6px 10px',
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => {
                      const uri = ytRedirectUri || `${window.location.origin}/api/youtube/callback`;
                      navigator.clipboard?.writeText(uri).catch(() => {});
                      setToast({ type: 'saved', message: '📋 YouTube Redirect URI copied!' });
                      setTimeout(() => setToast(null), 2500);
                    }}
                  >
                    📋 Copy URI
                  </button>
                </div>
              </div>

              {/* Google OAuth Client ID & Secret Inputs (stored privately on server, never exposed via /api/get-settings) */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: '14px' }}>
                <div>
                  <label className="input-label" style={{ fontWeight: 'bold' }}>
                    🔑 Google OAuth Client ID
                  </label>
                  <input
                    type="text"
                    placeholder="123456789-xxxx.apps.googleusercontent.com"
                    className="text-input"
                    value={ytClientId}
                    onChange={(e) => setYtClientId(e.target.value)}
                    style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                  />
                </div>

                <div>
                  <label className="input-label" style={{ fontWeight: 'bold', display: 'flex', justifyContent: 'space-between' }}>
                    <span>🔒 Google OAuth Client Secret</span>
                    {ytHasClientSecret && (
                      <span style={{ fontSize: '0.8em', color: '#4ade80' }}>● Saved securely</span>
                    )}
                  </label>
                    <input
                      type="password"
                      placeholder={ytHasClientSecret ? 'Saved securely — leave blank to keep existing' : 'GOCSPX-...'}
                      className="text-input"
                      value={ytClientSecret}
                      onChange={(e) => setYtClientSecret(e.target.value)}
                      style={{ width: '100%', fontFamily: 'monospace', marginTop: '4px' }}
                    />
                  </div>
                </div>

                {/* Account & App Credentials Toolbar */}
                <div className="yt-control-panel">
                  <div className="yt-control-bar">
                    <div className="yt-control-group">
                      <span className="yt-control-title" style={{ marginRight: '4px' }}>🔐 Account &amp; App Keys</span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        onClick={handleSaveYoutubeConfig}
                        disabled={ytSavingConfig || !ytClientId.trim() || (!ytClientSecret.trim() && !ytHasClientSecret)}
                      >
                        {ytSavingConfig ? '⏳ Saving...' : '💾 Save Google App Keys'}
                      </button>
                      {!settings.youtubeConnected && (
                        <button
                          type="button"
                          className="btn btn-primary btn-small"
                          disabled={!ytClientId.trim() || (!ytHasClientSecret && !ytClientSecret.trim()) || ytSavingConfig}
                          onClick={async () => {
                            if (!ytHasClientSecret || ytClientSecret.trim()) {
                              setYtSavingConfig(true);
                              try {
                                const res = await authenticatedFetch('/api/youtube/config', {
                                  method: 'POST',
                                  body: JSON.stringify({
                                    clientId: ytClientId.trim(),
                                    clientSecret: ytClientSecret.trim(),
                                  }),
                                });
                                const data = await res.json().catch(() => ({}));
                                if (!res.ok || !data.success) {
                                  setYtActionFeedback({ success: false, message: `❌ ${data.error || 'Failed to save Google keys'}` });
                                  setYtSavingConfig(false);
                                  return;
                                }
                                setYtHasClientSecret(true);
                              } catch (err) {
                                setYtActionFeedback({ success: false, message: `❌ ${err instanceof Error ? err.message : 'Save error'}` });
                                setYtSavingConfig(false);
                                return;
                              }
                            }
                            window.location.href = '/api/youtube/auth?returnTo=/settings';
                          }}
                          style={{
                            background: (ytClientId.trim() && (ytHasClientSecret || ytClientSecret.trim())) ? '#ff0033' : 'rgba(255,255,255,0.1)',
                            opacity: (ytClientId.trim() && (ytHasClientSecret || ytClientSecret.trim())) ? 1 : 0.5,
                          }}
                          title="Connect your YouTube channel via Google OAuth"
                        >
                          📺 Connect YouTube Account
                        </button>
                      )}
                    </div>

                    {settings.youtubeConnected && (
                      <div className="yt-control-group">
                        <a
                          href="/api/youtube/auth?returnTo=/settings"
                          className="btn btn-secondary btn-small"
                          style={{ background: 'rgba(34, 197, 94, 0.14)', borderColor: 'rgba(34, 197, 94, 0.38)', color: '#86efac' }}
                        >
                          🔄 Reconnect {settings.youtubeChannelTitle || 'YouTube'}
                        </a>
                        <button
                          type="button"
                          className="btn btn-danger btn-small"
                          onClick={handleDisconnectYoutube}
                        >
                          Disconnect
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Twitch -> YouTube Word / Phrase Replacements */}
                <div
                  style={{
                    background: 'rgba(255, 255, 255, 0.03)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderRadius: '10px',
                    padding: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '0.92em', color: '#f8fafc' }}>
                        🪄 Word Replacements (Twitch → YouTube)
                      </div>
                      <div style={{ fontSize: '0.78em', opacity: 0.72, marginTop: '2px' }}>
                        Automatically swap or remove words/tags from your Twitch title before sending it to YouTube (leave &ldquo;Replace with&rdquo; blank to delete a word like <code>!clip</code> or <code>@Lazesk</code>).
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => {
                        const existing = settings.youtubeTitleReplacements || [];
                        const next: YoutubeTitleReplacementRule[] = [
                          ...existing,
                          {
                            id: `yt_rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                            find: '',
                            replaceWith: '',
                            matchWholeWord: true,
                          },
                        ];
                        handleSettingsChange({ youtubeTitleReplacements: next });
                      }}
                    >
                      + Add Replacement
                    </button>
                  </div>

                  {(settings.youtubeTitleReplacements || []).length === 0 ? (
                    <div
                      style={{
                        fontSize: '0.8em',
                        opacity: 0.65,
                        padding: '10px 12px',
                        borderRadius: '8px',
                        background: 'rgba(0, 0, 0, 0.22)',
                        border: '1px dashed rgba(255, 255, 255, 0.12)',
                      }}
                    >
                      No replacement rules added yet. Click <strong>+ Add Replacement</strong> to replace a word (for example: <code>Twitch</code> → <code>YouTube</code>, or remove <code>!clip</code>).
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {(settings.youtubeTitleReplacements || []).map((rule) => {
                        const updateRule = (patch: Partial<YoutubeTitleReplacementRule>) => {
                          const next = (settings.youtubeTitleReplacements || []).map((item) =>
                            item.id === rule.id ? { ...item, ...patch } : item
                          );
                          handleSettingsChange({ youtubeTitleReplacements: next });
                        };
                        const deleteRule = () => {
                          const next = (settings.youtubeTitleReplacements || []).filter((item) => item.id !== rule.id);
                          handleSettingsChange({ youtubeTitleReplacements: next });
                        };

                        return (
                          <div
                            key={rule.id}
                            className="yt-rule-row"
                          >
                            <input
                              type="text"
                              className="text-input"
                              placeholder="Word in Twitch title (e.g. Twitch)"
                              value={rule.find}
                              maxLength={100}
                              onChange={(e) => updateRule({ find: e.target.value })}
                              style={{ flex: '1 1 150px', minWidth: '130px', margin: 0 }}
                            />
                            <span className="yt-rule-arrow" style={{ opacity: 0.65, fontWeight: 700, fontSize: '0.9em' }}>→</span>
                            <input
                              type="text"
                              className="text-input"
                              placeholder="YouTube word (empty = remove)"
                              value={rule.replaceWith}
                              maxLength={100}
                              onChange={(e) => updateRule({ replaceWith: e.target.value })}
                              style={{ flex: '1 1 150px', minWidth: '130px', margin: 0 }}
                            />
                            <label
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '5px',
                                fontSize: '0.78em',
                                opacity: 0.85,
                                cursor: 'pointer',
                                userSelect: 'none',
                                whiteSpace: 'nowrap',
                              }}
                              title="Only replace exact standalone words/tags instead of inside other words"
                            >
                              <input
                                type="checkbox"
                                checked={rule.matchWholeWord !== false}
                                onChange={(e) => updateRule({ matchWholeWord: e.target.checked })}
                              />
                              Exact word
                            </label>
                            <button
                              type="button"
                              className="btn btn-danger btn-small"
                              onClick={deleteRule}
                              title="Remove this replacement rule"
                              style={{ padding: '4px 8px' }}
                            >
                              ✕
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Title Casing Mode */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '10px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'rgba(0, 0, 0, 0.22)',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                    }}
                  >
                    <div style={{ flex: '1 1 220px' }}>
                      <div style={{ fontWeight: 700, fontSize: '0.84em', color: '#f8fafc' }}>
                        🔤 YouTube Title Casing
                      </div>
                      <div style={{ fontSize: '0.74em', opacity: 0.7, marginTop: '2px' }}>
                        Convert ALL CAPS Twitch titles to clean Title Case on YouTube (keeps acronyms like NYC, 7TV &amp; your custom replacement casing).
                      </div>
                    </div>
                    <select
                      className="text-input"
                      value={settings.youtubeTitleCaseMode || 'title_case'}
                      onChange={(e) =>
                        handleSettingsChange({
                          youtubeTitleCaseMode: e.target.value as 'title_case' | 'sentence_case' | 'as_is',
                        })
                      }
                      style={{ flex: '0 1 220px', minWidth: '185px', margin: 0 }}
                    >
                      <option value="title_case">✨ Title Case (Recommended)</option>
                      <option value="sentence_case">📝 Sentence case</option>
                      <option value="as_is">🔒 Keep Twitch Casing (As-Is)</option>
                    </select>
                  </div>

                  {/* Strip @mentions & !commands Toggle */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '10px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'rgba(0, 0, 0, 0.22)',
                      border: `1px solid ${(settings.youtubeStripMentionsAndCommands ?? true) ? 'rgba(34, 197, 94, 0.3)' : 'rgba(255, 255, 255, 0.08)'}`,
                    }}
                  >
                    <div style={{ flex: '1 1 220px' }}>
                      <div style={{ fontWeight: 700, fontSize: '0.84em', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span>🧹 Hide @mentions &amp; !commands on YouTube</span>
                        <span style={{ fontSize: '0.8em', fontWeight: 700, color: (settings.youtubeStripMentionsAndCommands ?? true) ? '#4ade80' : '#94a3b8' }}>
                          {(settings.youtubeStripMentionsAndCommands ?? true) ? 'ENABLED' : 'OFF'}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.74em', opacity: 0.7, marginTop: '2px' }}>
                        Automatically remove Twitch @tags (like <code>@Lazesk</code>) and chat commands (like <code>!clip</code>, <code>!discord</code>) from your YouTube title.
                      </div>
                    </div>
                    <label className="toggle-switch" title="Remove @mentions and !commands from YouTube titles">
                      <input
                        type="checkbox"
                        checked={settings.youtubeStripMentionsAndCommands ?? true}
                        onChange={(e) =>
                          handleSettingsChange({ youtubeStripMentionsAndCommands: e.target.checked })
                        }
                      />
                      <span className="toggle-slider"></span>
                    </label>
                  </div>

                  {/* Live Title Preview */}
                  {(() => {
                    const sampleInput =
                      ytPreviewInput ||
                      settings.youtubeLastSyncedTitle ||
                      'NYC IRL - Live on Twitch !clip @Lazesk';
                    const transformed = formatYoutubeTitleFromTwitch(
                      sampleInput,
                      settings.youtubeTitleReplacements,
                      settings.youtubeTitleCaseMode || 'title_case',
                      { stripMentionsAndCommands: settings.youtubeStripMentionsAndCommands ?? true }
                    );
                    const changed = transformed !== sanitizeYoutubeTitle(sampleInput);

                    return (
                      <div
                        style={{
                          background: 'rgba(15, 23, 42, 0.55)',
                          border: '1px solid rgba(255, 255, 255, 0.08)',
                          borderRadius: '8px',
                          padding: '10px 12px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                          fontSize: '0.8em',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                          <span style={{ fontWeight: 700, color: '#cbd5e1' }}>
                            👀 Live YouTube Title Preview
                          </span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            {changed && (
                              <span
                                style={{
                                  fontSize: '0.85em',
                                  padding: '1px 7px',
                                  borderRadius: '999px',
                                  background: 'rgba(34, 197, 94, 0.16)',
                                  border: '1px solid rgba(34, 197, 94, 0.35)',
                                  color: '#86efac',
                                  fontWeight: 700,
                                }}
                              >
                                Modified for YouTube
                              </span>
                            )}
                            {settings.twitchToken && settings.twitchBroadcasterId && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-small"
                                onClick={() => fetchTwitchPreviewTitle()}
                                disabled={ytFetchingLiveTitle}
                                style={{ padding: '2px 8px', fontSize: '0.88em' }}
                              >
                                {ytFetchingLiveTitle ? '⏳' : '↻ Load Twitch Title'}
                              </button>
                            )}
                          </div>
                        </div>
                        <input
                          type="text"
                          className="text-input"
                          placeholder="Type or load a Twitch title to test..."
                          value={ytPreviewInput}
                          onChange={(e) => setYtPreviewInput(e.target.value)}
                          style={{ width: '100%', fontSize: '0.92em', padding: '5px 8px', margin: 0 }}
                        />
                        <div style={{ color: '#e2e8f0', lineHeight: 1.45, wordBreak: 'break-word' }}>
                          <span style={{ opacity: 0.65 }}>YouTube result ({transformed.length}/100): </span>
                          <strong style={{ color: '#fca5a5' }}>
                            {transformed || '(empty title — add words or adjust rules)'}
                          </strong>
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* Auto-Schedule Next Stream When Current Stream Ends */}
                <div
                  style={{
                    background: 'rgba(255, 255, 255, 0.03)',
                    border: `1px solid ${settings.youtubeAutoScheduleOnEnd ? 'rgba(34, 197, 94, 0.35)' : 'rgba(255, 255, 255, 0.1)'}`,
                    borderRadius: '10px',
                    padding: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                    <div style={{ flex: '1 1 240px' }}>
                      <div style={{ fontWeight: 700, fontSize: '0.92em', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <span>📅 Auto-Schedule Next Stream on End</span>
                        <span style={{ fontSize: '0.78em', fontWeight: 700, color: settings.youtubeAutoScheduleOnEnd ? '#4ade80' : '#94a3b8' }}>
                          {settings.youtubeAutoScheduleOnEnd ? 'ENABLED' : 'OFF'}
                        </span>
                      </div>
                      <div style={{ fontSize: '0.78em', opacity: 0.72, marginTop: '2px' }}>
                        Every time your YouTube stream ends (via End YouTube or YouTube Auto-Stop), automatically create a clean next scheduled broadcast (with Auto-Start &amp; Auto-Stop) bound to your stream key.
                      </div>
                    </div>
                    <label className="toggle-switch" title="Automatically schedule next YouTube live broadcast after current stream ends">
                      <input
                        type="checkbox"
                        checked={settings.youtubeAutoScheduleOnEnd ?? false}
                        onChange={(e) => handleSettingsChange({ youtubeAutoScheduleOnEnd: e.target.checked })}
                      />
                      <span className="toggle-slider"></span>
                    </label>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 175px), 1fr))', gap: '10px' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <label className="input-label" style={{ fontWeight: 'bold', margin: 0, fontSize: '0.8em' }}>
                          🔑 Stream Key to Bind
                        </label>
                        {settings.youtubeConnected && (
                          <button
                            type="button"
                            onClick={loadYoutubeStreams}
                            disabled={ytLoadingStreams}
                            style={{ background: 'none', border: 'none', color: '#7dd3fc', fontSize: '0.74em', cursor: 'pointer', padding: 0 }}
                          >
                            {ytLoadingStreams ? '⏳' : '↻ Refresh'}
                          </button>
                        )}
                      </div>
                      <select
                        className="text-input"
                        value={settings.youtubeScheduleStreamId || ''}
                        onChange={(e) => handleSettingsChange({ youtubeScheduleStreamId: e.target.value })}
                        style={{ width: '100%' }}
                      >
                        <option value="">Auto (Default stream key)</option>
                        {ytStreamKeys.map((sk) => (
                          <option key={sk.id} value={sk.id}>
                            {sk.title}{sk.streamNameMasked ? ` (${sk.streamNameMasked})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px', gap: '6px' }}>
                        <label className="input-label" style={{ fontWeight: 'bold', margin: 0, fontSize: '0.8em' }}>
                          🔒 Privacy
                        </label>
                        {settings.youtubeConnected && ytLiveStatus?.broadcastId && (
                          <span style={{ fontSize: '0.68em', color: '#4ade80', fontWeight: 600 }}>
                            {ytUpdatingBroadcast ? '⏳ Updating YT...' : '⚡ Auto-applies live'}
                          </span>
                        )}
                      </div>
                      <select
                        className="text-input"
                        value={settings.youtubeSchedulePrivacy || 'public'}
                        disabled={ytUpdatingBroadcast}
                        onChange={(e) => {
                          const nextPrivacy = e.target.value as 'public' | 'unlisted' | 'private';
                          handleSettingsChange({ youtubeSchedulePrivacy: nextPrivacy });
                          if (settings.youtubeConnected && (!ytLiveStatus || Boolean(ytLiveStatus.broadcastId))) {
                            applySettingsToExistingYoutubeBroadcast({ privacyStatus: nextPrivacy });
                          }
                        }}
                        style={{ width: '100%' }}
                      >
                        <option value="public">🌐 Public</option>
                        <option value="unlisted">🔗 Unlisted</option>
                        <option value="private">🔒 Private</option>
                      </select>
                    </div>

                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px', gap: '6px' }}>
                        <label className="input-label" style={{ fontWeight: 'bold', margin: 0, fontSize: '0.8em' }}>
                          ⚡ Latency
                        </label>
                        {settings.youtubeConnected && (ytLiveStatus?.lifeCycleStatus === 'ready' || ytLiveStatus?.lifeCycleStatus === 'created') && (
                          <span style={{ fontSize: '0.68em', color: '#7dd3fc', fontWeight: 600 }}>
                            ⚡ Auto-applies
                          </span>
                        )}
                      </div>
                      <select
                        className="text-input"
                        value={settings.youtubeScheduleLatency || 'low'}
                        disabled={ytUpdatingBroadcast}
                        onChange={(e) => {
                          const nextLatency = e.target.value as 'normal' | 'low' | 'ultraLow';
                          handleSettingsChange({ youtubeScheduleLatency: nextLatency });
                          if (settings.youtubeConnected) {
                            if (!ytLiveStatus || ytLiveStatus.lifeCycleStatus === 'ready' || ytLiveStatus.lifeCycleStatus === 'created') {
                              applySettingsToExistingYoutubeBroadcast({ latencyPreference: nextLatency });
                            } else if (ytLiveStatus.isLive || ytLiveStatus.isStartingOrTesting) {
                              setYtActionFeedback({
                                success: true,
                                message: 'ℹ️ Latency saved for your next scheduled stream (YouTube locks latency once a stream is live).',
                              });
                            }
                          }
                        }}
                        style={{ width: '100%' }}
                      >
                        <option value="low">⚡ Low latency</option>
                        <option value="ultraLow">🚀 Ultra-low latency</option>
                        <option value="normal">🛡️ Normal latency</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px', gap: '8px', flexWrap: 'wrap' }}>
                      <label className="input-label" style={{ fontWeight: 'bold', margin: 0, fontSize: '0.8em' }}>
                        📝 Saved Description for Scheduled Streams
                      </label>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        {settings.youtubeConnected && ytLiveStatus?.broadcastId && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            disabled={ytUpdatingBroadcast}
                            onClick={() =>
                              applySettingsToExistingYoutubeBroadcast(
                                { description: settings.youtubeScheduleDescription || '' },
                                { explicitAction: true }
                              )
                            }
                            style={{ padding: '2px 8px', fontSize: '0.73em' }}
                            title="Push this saved description to your current scheduled or live YouTube broadcast right now"
                          >
                            {ytUpdatingBroadcast ? '⏳ Applying...' : '↻ Apply to Current YT Stream'}
                          </button>
                        )}
                        <span style={{ fontSize: '0.73em', opacity: 0.6 }}>
                          {(settings.youtubeScheduleDescription || '').length}/5000
                        </span>
                      </div>
                    </div>
                    <textarea
                      className="text-input"
                      rows={3}
                      maxLength={5000}
                      placeholder="Optional YouTube stream description (Discord, socials, rules, etc.) — saved automatically on every new scheduled stream..."
                      value={settings.youtubeScheduleDescription || ''}
                      onChange={(e) => handleSettingsChange({ youtubeScheduleDescription: e.target.value })}
                      style={{
                        width: '100%',
                        resize: 'vertical',
                        minHeight: '72px',
                        lineHeight: 1.45,
                        fontFamily: 'inherit',
                      }}
                    />
                    <div style={{ fontSize: '0.74em', opacity: 0.65, marginTop: '4px' }}>
                      Auto-saved for future schedules. Changing Privacy (and Latency when scheduled) auto-applies to your existing YouTube broadcast; click &ldquo;Apply to Current YT Stream&rdquo; to push description edits right away.
                    </div>
                  </div>

                  {/* Auto-End YouTube Immediately When OBS Stops */}
                  <div
                    style={{
                      paddingTop: '10px',
                      borderTop: '1px solid rgba(255, 255, 255, 0.08)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '10px',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                      <div style={{ flex: '1 1 240px' }}>
                        <div style={{ fontWeight: 700, fontSize: '0.88em', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span>🛑 Auto-End YouTube When OBS Stops</span>
                          <span style={{ fontSize: '0.78em', fontWeight: 700, color: settings.youtubeAutoEndOnObsStop ? '#4ade80' : '#94a3b8' }}>
                            {settings.youtubeAutoEndOnObsStop ? 'ENABLED' : 'OFF'}
                          </span>
                        </div>
                        <div style={{ fontSize: '0.76em', opacity: 0.72, marginTop: '2px' }}>
                          Instead of waiting 2–5 min for YouTube Auto-Stop after stopping OBS, automatically finalize your YouTube broadcast right away so the next stream schedules immediately.
                        </div>
                      </div>
                      <label className="toggle-switch" title="Automatically end active YouTube live broadcast when OBS stops streaming">
                        <input
                          type="checkbox"
                          checked={settings.youtubeAutoEndOnObsStop ?? false}
                          onChange={(e) => handleSettingsChange({ youtubeAutoEndOnObsStop: e.target.checked })}
                        />
                        <span className="toggle-slider"></span>
                      </label>
                    </div>

                    {settings.youtubeAutoEndOnObsStop && (
                      <div style={{ maxWidth: '380px' }}>
                        <label className="input-label" style={{ fontWeight: 'bold', marginBottom: '4px', fontSize: '0.79em' }}>
                          ⏱️ Delay Before Ending YouTube After OBS Stops
                        </label>
                        <select
                          className="text-input"
                          value={settings.youtubeAutoEndGraceSeconds ?? 15}
                          onChange={(e) => handleSettingsChange({ youtubeAutoEndGraceSeconds: Number(e.target.value) })}
                          style={{ width: '100%' }}
                        >
                          <option value={0}>⚡ Instant (0s — works even if OBS closes immediately)</option>
                          <option value={10}>⏱️ 10s safety delay</option>
                          <option value={15}>🛡️ 15s grace delay (Recommended)</option>
                          <option value={30}>🕒 30s grace delay</option>
                        </select>
                      </div>
                    )}
                  </div>
                </div>

              {/* Organized Stream & Schedule Actions */}
              {settings.youtubeConnected && (() => {
                const isYtActiveLive = Boolean(ytLiveStatus?.isLive || ytLiveStatus?.isStartingOrTesting);
                const isYtScheduledReady = Boolean(
                  ytLiveStatus &&
                  (ytLiveStatus.lifeCycleStatus === 'ready' || ytLiveStatus.lifeCycleStatus === 'created')
                );
                const ytStudioUrl =
                  ytLiveStatus?.studioUrl ||
                  (ytLiveStatus?.broadcastId
                    ? `https://studio.youtube.com/video/${encodeURIComponent(ytLiveStatus.broadcastId)}/livestreaming`
                    : undefined);
                return (
                  <div className="yt-control-panel">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                      <span className="yt-control-title">🎛️ Stream &amp; Schedule Actions</span>
                      {ytLiveStatus && (
                        <span
                          className={`yt-live-pill ${
                            ytLiveStatus.isLive
                              ? 'is-live'
                              : ytLiveStatus.isStartingOrTesting
                              ? 'is-testing'
                              : isYtScheduledReady
                              ? 'is-ready'
                              : 'is-offline'
                          }`}
                        >
                          <span
                            className="yt-live-dot"
                            style={{
                              background: ytLiveStatus.isLive
                                ? undefined
                                : ytLiveStatus.isStartingOrTesting
                                ? '#fbbf24'
                                : isYtScheduledReady
                                ? '#38bdf8'
                                : '#64748b',
                            }}
                          />
                          {ytLiveStatus.isLive
                            ? `YT LIVE${ytLiveStatus.privacyStatus ? ` • ${ytLiveStatus.privacyStatus.toUpperCase()}` : ''}${typeof ytLiveStatus.concurrentViewers === 'number' ? ` • ${ytLiveStatus.concurrentViewers} watching` : ''}`
                            : ytLiveStatus.isStartingOrTesting
                            ? `YT TESTING${ytLiveStatus.privacyStatus ? ` • ${ytLiveStatus.privacyStatus.toUpperCase()}` : ''}`
                            : isYtScheduledReady
                            ? `YT SCHEDULED (READY)${ytLiveStatus.privacyStatus ? ` • ${ytLiveStatus.privacyStatus.toUpperCase()}` : ''}`
                            : 'YT OFFLINE'}
                        </span>
                      )}
                    </div>

                    <div className="yt-control-bar">
                      <div className="yt-control-group">
                        <button
                          type="button"
                          className="btn btn-primary btn-small"
                          onClick={handleSyncYoutubeNow}
                          disabled={ytSyncingNow}
                          style={{ background: '#ff0033', borderColor: '#dc2626' }}
                        >
                          {ytSyncingNow ? '⏳ Syncing...' : '🔄 Sync Twitch Title Now'}
                        </button>

                        {isYtScheduledReady ? (
                          <>
                            <span
                              className="yt-schedule-ready-badge"
                              title={`Scheduled broadcast "${ytLiveStatus?.title || ytLiveStatus?.broadcastId}" already exists on YouTube — no duplicate will be created`}
                            >
                              📅 Schedule Already Exists{ytLiveStatus?.broadcastId ? ` (${ytLiveStatus.broadcastId})` : ''}
                            </span>
                            <button
                              type="button"
                              className="btn btn-danger btn-small"
                              onClick={handleDeleteScheduledYoutubeStream}
                              disabled={ytDeletingSchedule}
                              title="Delete the upcoming scheduled YouTube broadcast from YouTube Studio"
                            >
                              {ytDeletingSchedule ? '⏳ Deleting...' : '🗑️ Delete Schedule'}
                            </button>
                          </>
                        ) : !isYtActiveLive ? (
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            onClick={handleScheduleNextYoutubeStream}
                            disabled={ytSchedulingNow}
                            style={{ background: 'rgba(56, 189, 248, 0.14)', borderColor: 'rgba(56, 189, 248, 0.35)', color: '#7dd3fc' }}
                            title="Create & bind a clean scheduled YouTube broadcast right now using your selected stream key"
                          >
                            {ytSchedulingNow ? '⏳ Scheduling...' : '📅 Schedule Next Stream'}
                          </button>
                        ) : null}

                        {isYtActiveLive && (
                          <button
                            type="button"
                            className="btn btn-danger btn-small"
                            onClick={handleEndYoutubeStream}
                            disabled={ytEndingNow}
                            title="Immediately finalize and end your active YouTube live broadcast"
                          >
                            {ytEndingNow ? '⏳ Ending...' : '🛑 End YouTube Stream'}
                          </button>
                        )}
                      </div>

                      <div className="yt-control-group">
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => checkYoutubeLiveStatus(true)}
                          disabled={ytCheckingStatus}
                          title="Check whether your YouTube channel currently has an active or scheduled live stream"
                        >
                          {ytCheckingStatus ? '⏳ Checking...' : '📡 Check YouTube Live'}
                        </button>
                        {ytStudioUrl && (
                          <a
                            href={ytStudioUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-secondary btn-small"
                            style={{ background: 'rgba(139, 92, 246, 0.16)', borderColor: 'rgba(139, 92, 246, 0.4)', color: '#ddd6fe' }}
                            title="Open this broadcast directly in YouTube Studio Live Control Room"
                          >
                            ↗ Open in YT Studio
                          </a>
                        )}
                        {ytLiveStatus?.watchUrl && (
                          <a
                            href={ytLiveStatus.watchUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-secondary btn-small"
                            style={{ background: 'rgba(56, 189, 248, 0.14)', borderColor: 'rgba(56, 189, 248, 0.35)', color: '#7dd3fc' }}
                          >
                            ↗ Watch Page
                          </a>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Status Banner */}
              {(settings.youtubeLastSyncStatus || settings.youtubeLastSyncedTitle || ytActionFeedback) && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: '8px',
                    fontSize: '0.84em',
                    background:
                      ytActionFeedback?.success === false
                        ? 'rgba(239, 68, 68, 0.14)'
                        : 'rgba(255, 255, 255, 0.04)',
                    border: `1px solid ${
                      ytActionFeedback?.success === false
                        ? 'rgba(239, 68, 68, 0.4)'
                        : 'rgba(255, 255, 255, 0.12)'
                    }`,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                  }}
                >
                  {ytActionFeedback?.message && (
                    <div style={{ fontWeight: 700, color: ytActionFeedback.success ? '#86efac' : '#fca5a5' }}>
                      {ytActionFeedback.message}
                    </div>
                  )}
                  {settings.youtubeLastSyncStatus && (
                    <div style={{ opacity: 0.9 }}>
                      <strong>Last Sync Status:</strong> {settings.youtubeLastSyncStatus}
                      {settings.youtubeLastSyncedAt ? ` (${new Date(settings.youtubeLastSyncedAt).toLocaleTimeString()})` : ''}
                    </div>
                  )}
                  {settings.youtubeLastSyncedTitle && (
                    <div style={{ opacity: 0.78 }}>
                      <strong>Last Synced Title:</strong> &ldquo;{settings.youtubeLastSyncedTitle}&rdquo;
                    </div>
                  )}
                </div>
              )}
            </div>
          </CollapsibleSection>

          {/* Section 4: Automatic OBS Studio WebSocket Backup & Restore */}
          <CollapsibleSection
            id="obsbackup"
            title="OBS Studio Auto-Backup & Restore"
            icon="💾"
            hidden={!isSectionVisible('obsbackup')}
            isCollapsed={isSectionCollapsed('obsbackup')}
            onToggle={() => toggleSection('obsbackup')}
          >
            <ObsBackupPanel
              settings={settings}
              onSettingsChange={handleSettingsChange}
              onToast={(t) => setToast(t)}
            />
          </CollapsibleSection>

        </div>
        </AdminShell>
      </main>
      <OverlayPreviewModal
        isOpen={showOverlayPreview}
        onClose={() => setShowOverlayPreview(false)}
        urls={settings.urls}
        onUpdateUrls={handlePreviewUrlsChange}
      />
    </div>
  );
}

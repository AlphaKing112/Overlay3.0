"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { authenticatedFetch } from '@/lib/client-auth';
import { OverlaySettings, DEFAULT_OVERLAY_SETTINGS, LocationDisplayMode, MapZoomLevel, DisplayMode, TodoItem, UrlItem, ShoutoutData } from '@/types/settings';
import OBSWebSocket from 'obs-websocket-js';
import { fetchBitrateStats } from '@/utils/api-utils';
import { fetchTwitchSubPoints } from '@/utils/twitch-subs';
import { getEffectiveDailySubs, getTodoSubProgress, sortTodosForDisplay, reconcileTodoBaselinesOnTotalDrop } from '@/utils/todo-challenges';
import { API_KEYS } from '@/utils/overlay-constants';
import * as workerTimers from 'worker-timers';
import { parseCoordinateString, distanceInMeters, calculateDistanceProgress } from '@/utils/location-utils';
import { DistanceTracker } from '@/components/DistanceTracker';
import { CountdownTimer } from '@/components/CountdownTimer';
import { AdminShell, CollapsibleSection, type AdminNavCategory, type AdminNavSection } from '@/components/AdminShell';
import { formatSecondsClock, formatAddedTimeText, getCountdownDisplaySeconds, computeDonationAddedSeconds } from '@/lib/countdown-helper';
import type { CountdownAddEvent, CountdownColor, CountdownDesign, CountdownPosition, CountdownDonoRateMode } from '@/types/settings';
import {
  safeObsStreamControl,
  safeObsStreamControlResult,
  safeObsRefreshCycle,
  withTempObsConnection,
  disconnectObsSafely,
  formatObsError
} from '@/lib/obs-helper';
import type { ObsTelemetryStats } from '@/types/obs-telemetry';
import '@/styles/admin.css';

declare global {
  interface Window {
    RealtimeIRL?: {
      forPullKey: (key: string) => {
        addListener: (cb: (p: unknown) => void) => void;
      };
    };
  }
}

export default function AdminPage() {
  const router = useRouter();
  const [settings, setSettings] = useState<OverlaySettings>(DEFAULT_OVERLAY_SETTINGS);
  const settingsRef = useRef<OverlaySettings>(DEFAULT_OVERLAY_SETTINGS);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const [isLoading, setIsLoading] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [toast, setToast] = useState<{ type: 'saving' | 'saved' | 'error'; message: string } | null>(null);
  const [syncStatus, setSyncStatus] = useState<'connected' | 'disconnected' | 'syncing'>('disconnected');
  const lastSyncedToken = useRef<string | null>(null);

  // OBS State
  const obsRef = useRef<OBSWebSocket | null>(null);
  const [obsStatus, setObsStatus] = useState<'connected' | 'disconnected' | 'connecting'>('disconnected');
  const [obsUrlInput, setObsUrlInput] = useState('ws://127.0.0.1:4455');
  const [obsPasswordInput, setObsPasswordInput] = useState('');
  const [obsScenes, setObsScenes] = useState<{ sceneName: string }[]>([]);
  const [obsCurrentScene, setObsCurrentScene] = useState<string>('');
  const [obsErrorLog, setObsErrorLog] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [isStreamingToggling, setIsStreamingToggling] = useState(false);
  const [detectedLiveBitrate, setDetectedLiveBitrate] = useState<number | null>(null);
  const [obsTelemetry, setObsTelemetry] = useState<ObsTelemetryStats | null>(null);
  const [showObsLogs, setShowObsLogs] = useState<boolean>(false);

  // Continuous OBS Telemetry Polling (receives Dropped Frames, Uptime, CPU %, FPS from cloud or direct OBS connection)
  useEffect(() => {
    if (settings.obsTelemetryEnabled !== true) {
      setObsTelemetry(null);
      return;
    }

    let isActive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wasStreaming = false;
    let lastCloudPostAt = 0;
    let lastCloudState: { streaming: boolean; recording: boolean; scene: string; droppedFrames: number } | null = null;

    const scheduleNext = (delayMs?: number) => {
      if (!isActive) return;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined' && document.hidden) return;
      const configuredInterval = (settings.obsTelemetryInterval || 45) * 1000;
      const defaultMs = obsRef.current && obsStatus === 'connected'
        ? Math.min(10000, configuredInterval)
        : configuredInterval;
      timer = setTimeout(fetchTelemetry, delayMs ?? defaultMs);
    };

    const fetchTelemetry = async () => {
      if (!isActive) return;

      // 1. If Admin has an active direct OBS WebSocket connection, query OBS directly for 0ms lag
      if (obsRef.current && obsStatus === 'connected') {
        try {
          const [streamStatus, recordStatus, stats, currentSceneData] = await Promise.allSettled([
            obsRef.current.call('GetStreamStatus' as any),
            obsRef.current.call('GetRecordStatus' as any),
            obsRef.current.call('GetStats' as any),
            obsRef.current.call('GetCurrentProgramScene' as any)
          ]);

          const stream = streamStatus.status === 'fulfilled' ? (streamStatus.value as any) : null;
          const record = recordStatus.status === 'fulfilled' ? (recordStatus.value as any) : null;
          const st = stats.status === 'fulfilled' ? (stats.value as any) : null;
          const scene = currentSceneData.status === 'fulfilled' ? (currentSceneData.value as any) : null;

          const isLive = Boolean(stream?.outputActive);
          const isRec = Boolean(record?.outputActive);

          wasStreaming = isLive;

          const droppedFrames = stream?.outputSkippedFrames ?? 0;
          const totalFrames = stream?.outputTotalFrames ?? 0;
          const droppedFramesPercent = totalFrames > 0
            ? parseFloat(((droppedFrames / totalFrames) * 100).toFixed(1))
            : 0;

          const cpuUsagePercent = st?.cpuUsage ? parseFloat(st.cpuUsage.toFixed(1)) : 0;
          const fps = st?.activeFps ? parseFloat(st.activeFps.toFixed(2)) : 60;
          const currentScene = scene?.currentProgramSceneName || scene?.sceneName || '';

          const localData: ObsTelemetryStats = {
            online: true,
            streaming: isLive,
            recording: isRec,
            uptimeTimecode: stream?.outputTimecode || (isLive ? '00:00:00' : undefined),
            uptimeDurationMs: stream?.outputDuration,
            outputBytes: stream?.outputBytes,
            droppedFrames,
            totalFrames,
            droppedFramesPercent,
            cpuUsagePercent,
            memoryUsageMb: st?.memoryUsage ? Math.round(st.memoryUsage) : undefined,
            fps,
            renderSkippedFrames: st?.renderSkippedFrames,
            renderTotalFrames: st?.renderTotalFrames,
            currentScene,
            updatedAt: Date.now()
          };

          if (isActive) {
            setObsTelemetry(localData);
          }

          // Only push cloud telemetry on state transitions or heartbeat (avoids blind 10s POSTs)
          const postNow = Date.now();
          const configuredHeartbeat = Math.max(45000, (settings.obsTelemetryInterval || 45) * 1000);
          const effectiveHeartbeat = isLive ? configuredHeartbeat : Math.max(150000, configuredHeartbeat * 3);
          const criticalTelemetryChange =
            !lastCloudState ||
            lastCloudState.streaming !== isLive ||
            lastCloudState.recording !== isRec ||
            lastCloudState.scene !== currentScene ||
            lastCloudState.droppedFrames !== droppedFrames;

          if (criticalTelemetryChange || postNow - lastCloudPostAt >= effectiveHeartbeat) {
            lastCloudPostAt = postNow;
            lastCloudState = { streaming: isLive, recording: isRec, scene: currentScene, droppedFrames };
            fetch('/api/obs-telemetry', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(localData)
            }).catch(() => {});
          }

          scheduleNext();
          return;
        } catch {
          // Fallback to cloud fetch
        }
      }

      // 2. Fetch from Cloud API (with cache: 'no-store' to prevent browser caching stale offline state)
      try {
        const res = await fetch('/api/obs-telemetry', { cache: 'no-store' });
        if (res.ok && isActive) {
          const data: ObsTelemetryStats = await res.json();
          setObsTelemetry(data);

          const isLive = Boolean(data.streaming);
          wasStreaming = isLive;
        }
      } catch {
        // Ignore telemetry fetch errors
      }

      scheduleNext();
    };

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        scheduleNext(300);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    fetchTelemetry();

    return () => {
      isActive = false;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [settings.obsTelemetryEnabled, settings.obsTelemetryInterval, obsStatus]);

  // Collapsible Sections dropdown state
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('admin_collapsed_sections');
        if (saved) return JSON.parse(saved);
      } catch {}
    }
    return {};
  });

  const toggleSection = (sectionId: string) => {
    setCollapsedSections(prev => {
      const next = { ...prev, [sectionId]: !prev[sectionId] };
      try {
        localStorage.setItem('admin_collapsed_sections', JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  const isSectionCollapsed = (sectionId: string) => !!collapsedSections[sectionId];

  const expandAllSections = () => {
    setCollapsedSections({});
    try { localStorage.setItem('admin_collapsed_sections', JSON.stringify({})); } catch {}
  };

  const collapseAllSections = () => {
    const allCollapsed: Record<string, boolean> = {
      global: true,
      location: true,
      minimap: true,
      altitudespeed: true,
      calories: true,
      distance: true,
      donation: true,
      subgoals: true,
      countdown: true,
      shoutout: true,
      bitrate: true,
      todo: true,
      socials: true,
      urls: true,
    };
    setCollapsedSections(allCollapsed);
    try { localStorage.setItem('admin_collapsed_sections', JSON.stringify(allCollapsed)); } catch {}
  };

  const [activeCategory, setActiveCategory] = useState<string>('all');
  const [sectionSearch, setSectionSearch] = useState<string>('');
  const [showActiveOnly, setShowActiveOnly] = useState<boolean>(false);

  const adminCategories: AdminNavCategory[] = [
    { id: 'all', label: 'All Sections', icon: '✨' },
    { id: 'hud', label: 'Overlay HUD', icon: '🎨' },
    { id: 'goals', label: 'Goals & Timer', icon: '🎯' },
    { id: 'trackers', label: 'Map & Trackers', icon: '🗺️' },
    { id: 'chat', label: 'Chat & Network', icon: '📣' },
    { id: 'embeds', label: 'Links & Embeds', icon: '🔗' },
  ];

  const adminSections: AdminNavSection[] = [
    { id: 'global', title: 'Global Styling & Fonts', icon: '🎨', category: 'hud', keywords: 'font theme background stroke color' },
    { id: 'location', title: 'Location, Time & Weather', icon: '📍', category: 'hud', isActive: settings.showTimeWeatherLocation !== false, keywords: 'gps weather clock date temperature city' },
    { id: 'socials', title: 'Social Media Rotator', icon: '📲', category: 'hud', isActive: settings.showSocials !== false, keywords: 'kick twitch youtube instagram tiktok x' },
    { id: 'countdown', title: 'Subathon / Countdown', icon: '⏱️', category: 'goals', isActive: Boolean(settings.showCountdown), keywords: 'timer subathon add time animation design sub dono' },
    { id: 'donation', title: 'Donation Goals & SE', icon: '💰', category: 'goals', isActive: Boolean(settings.showDonationGoals), keywords: 'streamelements tip money goal dono' },
    { id: 'subgoals', title: 'Twitch Sub Goals', icon: '🔔', category: 'goals', isActive: Boolean(settings.showSubGoals), keywords: 'subscribers daily total goals' },
    { id: 'todo', title: 'To-Do & Sub Challenges', icon: '✅', category: 'goals', isActive: Boolean(settings.showTodoList), keywords: 'tasks checklist challenges new subs' },
    { id: 'minimap', title: 'Map', icon: '🗺️', category: 'trackers', isActive: Boolean(settings.showMinimap || settings.minimapSpeedBased), keywords: 'minimap zoom style circle square full map' },
    { id: 'distance', title: 'Distance Goal Bar', icon: '🛼', category: 'trackers', isActive: Boolean(settings.showDistanceTracker), keywords: 'gps destination miles km progress walk' },
    { id: 'altitudespeed', title: 'Altitude & Speed', icon: '📊', category: 'trackers', keywords: 'elevation mph kmh speed altitude' },
    { id: 'calories', title: 'Calorie Tracker', icon: '🔥', category: 'trackers', isActive: Boolean(settings.showCalorieTracker), keywords: 'kcal burn fitness' },
    { id: 'shoutout', title: 'Chat Commands & Alerts', icon: '📣', category: 'chat', keywords: 'twitch bot pic clip raid shoutout noalbs' },
    { id: 'bitrate', title: 'Bitrate & Network', icon: '📡', category: 'chat', keywords: 'belabox low bitrate alert rtt threshold' },
    { id: 'urls', title: 'Custom Links & Embeds', icon: '🔗', category: 'embeds', isActive: Boolean(settings.urls && settings.urls.some(u => u.active)), keywords: 'browser source iframe widget' },
  ];

  const isSectionVisible = (sectionId: string): boolean => {
    const meta = adminSections.find((s) => s.id === sectionId);
    if (!meta) return true;
    if (activeCategory !== 'all' && meta.category !== activeCategory) return false;
    if (showActiveOnly && meta.isActive === false) return false;
    if (showActiveOnly && meta.isActive === undefined) return false;
    const q = sectionSearch.trim().toLowerCase();
    if (q) {
      const hay = `${meta.title} ${meta.keywords || ''} ${meta.id}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  const visibleSectionsCount = adminSections.filter((s) => isSectionVisible(s.id)).length;

  const jumpToSection = (sectionId: string) => {
    const meta = adminSections.find((s) => s.id === sectionId);
    if (meta && activeCategory !== 'all' && meta.category !== activeCategory) {
      setActiveCategory('all');
    }
    if (showActiveOnly && meta && !meta.isActive) {
      setShowActiveOnly(false);
    }
    if (sectionSearch) setSectionSearch('');
    setCollapsedSections((prev) => {
      if (!prev[sectionId]) return prev;
      const next = { ...prev, [sectionId]: false };
      try { localStorage.setItem('admin_collapsed_sections', JSON.stringify(next)); } catch {}
      return next;
    });
    setTimeout(() => {
      const el = document.getElementById(`section-${sectionId}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  };

  // Custom location input state (for debouncing)
  const [customLocationInput, setCustomLocationInput] = useState('');
  const customLocationTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Todo add & editing state (supports both standard tasks and Twitch Sub-Goal Challenges)
  const [newTodoType, setNewTodoType] = useState<'task' | 'sub_challenge'>('task');
  const [newTodoText, setNewTodoText] = useState('');
  const [newTodoGoal, setNewTodoGoal] = useState('');
  const [newTodoSubGoal, setNewTodoSubGoal] = useState('10');
  const [newTodoSubSource, setNewTodoSubSource] = useState<'challenge' | 'daily' | 'total'>('challenge');

  const [editingTodoId, setEditingTodoId] = useState<string | null>(null);
  const [editingTodoText, setEditingTodoText] = useState('');
  const [editingTodoType, setEditingTodoType] = useState<'task' | 'sub_challenge'>('task');
  const [editingTodoGoal, setEditingTodoGoal] = useState('');
  const [editingTodoSubGoal, setEditingTodoSubGoal] = useState('10');
  const [editingTodoSubSource, setEditingTodoSubSource] = useState<'challenge' | 'daily' | 'total'>('challenge');

  // Page Transition State
  const [isNavigatingToSettings, setIsNavigatingToSettings] = useState(false);

  const handleGoToSettings = (e: React.MouseEvent) => {
    e.preventDefault();
    if (isNavigatingToSettings) return;
    setIsNavigatingToSettings(true);
    setTimeout(() => {
      router.push('/settings');
    }, 280);
  };

  // URL input state
  const [urlLabelInput, setUrlLabelInput] = useState('');
  const [urlAddressInput, setUrlAddressInput] = useState('');
  const [urlTypeInput, setUrlTypeInput] = useState<'text' | 'embed'>('text');
  const [urlResolutionInput, setUrlResolutionInput] = useState<'800x600' | '720p' | '1080p'>('1080p');

  // URL editing state
  const [editingUrlId, setEditingUrlId] = useState<string | null>(null);
  const [editingUrlLabel, setEditingUrlLabel] = useState('');
  const [editingUrlAddress, setEditingUrlAddress] = useState('');

  // Donation Goal input state
  const [newGoalName, setNewGoalName] = useState('');
  const [newGoalTarget, setNewGoalTarget] = useState('');
  const [newGoalCurrent, setNewGoalCurrent] = useState('0');
  const [newGoalDuration, setNewGoalDuration] = useState('0');

  // Fill animation test state (runs locally in preview without spamming Redis)
  const [isTestingFillAnimation, setIsTestingFillAnimation] = useState(false);
  const [localTestFillProgress, setLocalTestFillProgress] = useState<number | null>(null);
  const testFillTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const testFillResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Distance coordinate inputs (allow typing '-' or partial decimals without snapping to 0) & place search
  const activeCoordFieldRef = useRef<'destLat' | 'destLon' | 'startLat' | 'startLon' | null>(null);
  const [destLatInput, setDestLatInput] = useState('');
  const [destLonInput, setDestLonInput] = useState('');
  const [startLatInput, setStartLatInput] = useState('');
  const [startLonInput, setStartLonInput] = useState('');
  const [destSearchQuery, setDestSearchQuery] = useState('');
  const [destSearchResults, setDestSearchResults] = useState<Array<{ displayName: string; shortName: string; lat: number; lon: number }>>([]);
  const [isSearchingDest, setIsSearchingDest] = useState(false);
  const [destSearchError, setDestSearchError] = useState('');

  // Debounce save ref
  const saveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const latestMergedSettingsRef = useRef<OverlaySettings | null>(null);

  // Shoutout state
  const [shoutoutUsername, setShoutoutUsername] = useState('');
  const [shoutoutMessage, setShoutoutMessage] = useState('Collab Streamer');
  const [shoutoutDuration, setShoutoutDuration] = useState(15);
  const [isTriggeringShoutout, setIsTriggeringShoutout] = useState(false);

  // Chat Commands sub-navigation tab & webhook test states
  const [commandSubTab, setCommandSubTab] = useState<'all' | 'clip' | 'pic' | 'so'>('all');
  const [isTestingPicWebhook, setIsTestingPicWebhook] = useState(false);
  const [picTestStatus, setPicTestStatus] = useState<{ success?: boolean; message?: string } | null>(null);
  const [isTestingClipWebhook, setIsTestingClipWebhook] = useState(false);
  const [clipTestStatus, setClipTestStatus] = useState<{ success?: boolean; message?: string } | null>(null);

  // Test Discord Pic Webhook
  const handleTestPicWebhook = async () => {
    if (!settings.discordPicWebhookUrl) {
      setPicTestStatus({ success: false, message: 'Please enter a Discord Webhook URL first.' });
      return;
    }
    setIsTestingPicWebhook(true);
    setPicTestStatus(null);
    try {
      const res = await fetch('/api/pic-command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'test',
          webhookUrl: settings.discordPicWebhookUrl,
          pointsCost: settings.picPointsCost ?? 200
        })
      });
      const data = await res.json();
      if (data.success) {
        setPicTestStatus({ success: true, message: '✅ Test snapshot card posted to Discord successfully!' });
      } else {
        setPicTestStatus({ success: false, message: `❌ Discord test failed: ${data.error || 'Check webhook URL'}` });
      }
    } catch (err: any) {
      setPicTestStatus({ success: false, message: `❌ Test error: ${err.message}` });
    } finally {
      setIsTestingPicWebhook(false);
    }
  };

  // Test Discord Clip Webhook
  const handleTestClipWebhook = async () => {
    const targetUrl = settings.discordClipWebhookUrl || settings.discordPicWebhookUrl;
    if (!targetUrl) {
      setClipTestStatus({ success: false, message: 'Please enter a Discord Clip Webhook URL first (or configure Pic Webhook).' });
      return;
    }
    setIsTestingClipWebhook(true);
    setClipTestStatus(null);
    try {
      const res = await fetch('/api/clip-command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'test',
          webhookUrl: targetUrl,
          pointsCost: settings.clipPointsCost ?? 300
        })
      });
      const data = await res.json();
      if (data.success) {
        setClipTestStatus({ success: true, message: '✅ Test notification posted to Discord clip channel successfully!' });
      } else {
        setClipTestStatus({ success: false, message: `❌ Discord test failed: ${data.error || 'Check webhook URL'}` });
      }
    } catch (err: any) {
      setClipTestStatus({ success: false, message: `❌ Test error: ${err.message}` });
    } finally {
      setIsTestingClipWebhook(false);
    }
  };

  const handleTestChatAnnouncement = async () => {
    if (!settings.twitchToken || !settings.twitchBroadcasterId) {
      setToast({ type: 'error', message: 'Twitch is not connected! Please click the Twitch Login button at the top to connect.' });
      setTimeout(() => setToast(null), 4500);
      return;
    }

    setToast({ type: 'saving', message: 'Testing Twitch Chat Announcement...' });
    try {
      const clientId = API_KEYS.TWITCH_CLIENT_ID;
      const tpl = settings.shoutoutAnnouncementTemplate || '📣 Shoutout to @{username} {game}at {url} !';
      const testMsg = tpl
        .replace(/\{username\}/gi, 'xQc')
        .replace(/\{name\}/gi, 'xQc')
        .replace(/\{game\}/gi, 'playing Just Chatting ')
        .replace(/\{url\}/gi, 'https://twitch.tv/xqc');

      const res = await fetch('/api/twitch-announcement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          broadcasterId: settings.twitchBroadcasterId,
          token: settings.twitchToken,
          clientId,
          message: testMsg,
          color: 'primary'
        })
      });

      const data = await res.json();
      if (data.success) {
        setToast({ type: 'saved', message: '✅ Test Chat Announcement posted to your Twitch chat!' });
      } else {
        console.warn('Twitch announcement test response:', data);
        setToast({ type: 'error', message: `Twitch API: ${data.error || data.reason || 'Failed to post message. Disconnect & Reconnect Twitch Login at the top.'}` });
      }
      setTimeout(() => setToast(null), 5000);
    } catch (err) {
      console.error('Test announcement error:', err);
      setToast({ type: 'error', message: 'Failed to test chat announcement. Check network or reconnect Twitch.' });
      setTimeout(() => setToast(null), 5000);
    }
  };

  const handleTriggerShoutout = async (userToShoutout?: string) => {
    const targetUser = (userToShoutout || shoutoutUsername || '').trim().replace(/^@/, '');
    if (!targetUser) {
      setToast({ type: 'error', message: 'Please enter a Twitch username to shoutout.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    setIsTriggeringShoutout(true);
    setToast({ type: 'saving', message: `Fetching @${targetUser} profile from Twitch...` });

    try {
      const clientId = API_KEYS.TWITCH_CLIENT_ID;
      const res = await fetch(`/api/twitch-user?username=${encodeURIComponent(targetUser)}&token=${settings.twitchToken || ''}&clientId=${clientId}`);
      const userData = await res.json();

      const newShoutout: ShoutoutData = {
        username: targetUser.toLowerCase(),
        displayName: userData.displayName || targetUser,
        avatarUrl: userData.avatarUrl,
        gameName: userData.gameName,
        title: userData.title,
        customText: shoutoutMessage || 'Collab Streamer',
        active: true,
        triggeredAt: Date.now(),
        durationSeconds: settings.shoutoutDuration || shoutoutDuration || 15
      };

      await handleSettingsChange({ shoutout: newShoutout });

      setToast({ type: 'saved', message: `Shoutout for @${userData.displayName || targetUser} sent to overlay!` });
      setTimeout(() => setToast(null), 3000);
    } catch (err) {
      console.error('Shoutout error:', err);
      const fallbackShoutout: ShoutoutData = {
        username: targetUser.toLowerCase(),
        displayName: targetUser,
        avatarUrl: `https://decapi.me/twitch/avatar/${targetUser}`,
        customText: shoutoutMessage || 'Collab Streamer',
        active: true,
        triggeredAt: Date.now(),
        durationSeconds: settings.shoutoutDuration || shoutoutDuration || 15
      };
      await handleSettingsChange({ shoutout: fallbackShoutout });
      setToast({ type: 'saved', message: `Shoutout sent for @${targetUser}!` });
      setTimeout(() => setToast(null), 3000);
    } finally {
      setIsTriggeringShoutout(false);
    }
  };

  const handleClearShoutout = async () => {
    setSettings(prev => ({ ...prev, shoutout: null }));
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('overlay_settings_backup');
        if (stored) {
          const parsed = JSON.parse(stored);
          parsed.shoutout = null;
          localStorage.setItem('overlay_settings_backup', JSON.stringify(parsed));
        }
      } catch {}
    }
    await handleSettingsChange({ shoutout: null });
    setToast({ type: 'saved', message: 'Shoutout cleared.' });
    setTimeout(() => setToast(null), 3000);
  };

  // Countdown timer tick state for Donation Goals countdown
  const [timeTick, setTimeTick] = useState(Date.now());
  useEffect(() => {
    const interval = setInterval(() => {
      setTimeTick(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, []);



  // Check authentication status and refresh session
  useEffect(() => {
    const checkAuth = async () => {
      try {
        // Add timeout to prevent infinite loading
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout

        const res = await authenticatedFetch('/api/refresh-session', {
          method: 'POST',
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (res.ok) {
          const data = await res.json();
          if (data.success) {
            setIsAuthenticated(true);
            refreshSession();
          } else {
            router.push('/login');
          }
        } else if (res.status === 401) {
          router.push('/login');
          return;
        } else {
          // Handle other HTTP errors
          console.error('Authentication check failed with status:', res.status);
          router.push('/login');
          return;
        }
      } catch (error) {
        console.error('Authentication check error:', error);
        if (error instanceof Error && error.name === 'AbortError') {
          console.error('Authentication check timed out');
        }
        router.push('/login');
        return;
      }
    };

    checkAuth();
  }, [router]);

  // Session refresh function
  const refreshSession = async () => {
    try {
      await authenticatedFetch('/api/refresh-session', {
        method: 'POST',
      });
    } catch (error) {
      console.warn('Session refresh error:', error);
    }
  };

  // Periodic session refresh to prevent expiry
  useEffect(() => {
    if (!isAuthenticated) return;

    // Refresh session every 6 hours (before 7-day expiry)
    const refreshInterval = setInterval(refreshSession, 6 * 60 * 60 * 1000); // 6 hours

    return () => clearInterval(refreshInterval);
  }, [isAuthenticated]);

  const loadSettings = useCallback(async () => {
    try {
      setSyncStatus('syncing');
      // Add timeout to prevent infinite loading
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout

      const res = await authenticatedFetch('/api/get-settings', {
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        if (res.status === 401) {
          router.push('/login');
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data) {
        // LocalStorage backup check & auto-restore if server data lost custom items
        try {
          const storedBackupStr = typeof window !== 'undefined' ? localStorage.getItem('overlay_settings_backup') : null;
          if (storedBackupStr) {
            const storedBackup = JSON.parse(storedBackupStr);
            const serverHasNoUrls = !data.urls || data.urls.length === 0;
            const backupHasUrls = storedBackup.urls && storedBackup.urls.length > 0;
            const serverHasNoSocials = !data.socialName;
            const backupHasSocials = storedBackup.socialName;

            if ((serverHasNoUrls && backupHasUrls) || (serverHasNoSocials && backupHasSocials)) {
              console.log('🔄 Auto-restoring settings backup from localStorage to server...');
              const restoredSettings = {
                ...data,
                ...(backupHasUrls ? { urls: storedBackup.urls, showUrls: storedBackup.showUrls ?? true } : {}),
                ...(backupHasSocials ? { socialName: storedBackup.socialName, showSocials: storedBackup.showSocials ?? true } : {})
              };

              // Re-save restored settings back to KV server
              authenticatedFetch('/api/save-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(restoredSettings)
              }).catch(err => console.error('Failed to sync restored settings to server:', err));

              setSettings(restoredSettings);
              setSyncStatus('connected');
              return;
            }
          }
          // Save fresh server settings as local backup
          if (typeof window !== 'undefined') {
            localStorage.setItem('overlay_settings_backup', JSON.stringify(data));
          }
        } catch (backupErr) {
          console.warn('LocalStorage backup error:', backupErr);
        }

        setSettings(data);
        setSyncStatus('connected');
      }
    } catch (error) {
      console.error('Failed to load settings:', error);
      if (error instanceof Error && error.name === 'AbortError') {
        console.error('Settings load timed out');
      }
      setSyncStatus('disconnected');
    } finally {
      setIsLoading(false);
    }
  }, [router]);

  useEffect(() => {
    loadSettings();

    let isActive = true;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;

    const schedulePoll = (delayMs?: number) => {
      if (!isActive) return;
      if (pollTimer) clearTimeout(pollTimer);
      if (typeof document !== 'undefined' && document.hidden) return;
      pollTimer = setTimeout(pollSettings, delayMs ?? 30000);
    };

    const pollSettings = async () => {
      if (!isActive) return;
      // Skip overwriting local admin state if the user edited/saved settings within the last 5 seconds
      if (Date.now() - lastLocalEditTimeRef.current < 5000 || saveTimeoutRef.current) {
        schedulePoll();
        return;
      }
      try {
        const res = await fetch('/api/get-settings');
        if (res.ok) {
          const settingsData = await res.json();
          if (settingsData && isActive && Date.now() - lastLocalEditTimeRef.current >= 5000) {
            setSyncStatus((currentStatus) => {
              if (currentStatus === 'connected') {
                setSettings((prevSettings) => {
                  const nextObsStreamCommandsEnabled = settingsData.obsStreamCommandsEnabled !== undefined
                    ? settingsData.obsStreamCommandsEnabled
                    : (prevSettings.obsStreamCommandsEnabled ?? true);

                  const updated = {
                    ...DEFAULT_OVERLAY_SETTINGS,
                    ...prevSettings,
                    ...settingsData,
                    obsStreamCommandsEnabled: nextObsStreamCommandsEnabled,
                    shoutout: settingsData.shoutout !== undefined ? settingsData.shoutout : null
                  } as OverlaySettings;
                  settingsRef.current = updated;
                  return updated;
                });
              }
              return currentStatus;
            });
          }
        }
      } catch {
        // Ignore transient polling errors
      }
      schedulePoll();
    };

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        schedulePoll(500);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    schedulePoll();

    return () => {
      isActive = false;
      if (pollTimer) clearTimeout(pollTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [loadSettings]);

  const lastLocalEditTimeRef = useRef<number>(0);

  const handleSettingsChange = useCallback(async (updates: Partial<OverlaySettings>) => {
    lastLocalEditTimeRef.current = Date.now();
    const base = settingsRef.current || settings;
    const mergedSettings = { ...base, ...updates };

    // Handle minimap logic conflicts
    if (updates.showMinimap !== undefined && updates.showMinimap) {
      mergedSettings.minimapSpeedBased = false;
    }
    if (updates.minimapSpeedBased !== undefined && updates.minimapSpeedBased) {
      mergedSettings.showMinimap = false;
    }

    // 1. Update UI state IMMEDIATELY for 0ms lag on sliders & position buttons
    setSettings(mergedSettings);
    settingsRef.current = mergedSettings;
    latestMergedSettingsRef.current = mergedSettings;

    // Broadcast immediately to any same-browser /overlay tab for 0ms preview updates
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        const bc = new BroadcastChannel('overlay_settings_sync');
        bc.postMessage(mergedSettings);
        bc.close();
      } catch {}
    }

    // Save all toggle switches / array updates immediately (0ms delay), only debounce continuous slider/text drags
    const hasBooleanOrArrayUpdate = Object.values(updates).some(v => typeof v === 'boolean' || Array.isArray(v));
    const isInstantSaveKey = hasBooleanOrArrayUpdate || updates.obsStreamCommandsEnabled !== undefined || updates.shoutout !== undefined || updates.obsTelemetryEnabled !== undefined || updates.obsTelemetryInterval !== undefined || updates.picCommandEnabled !== undefined || updates.picShowOnOverlay !== undefined || updates.clipCommandEnabled !== undefined || updates.clipShowOnOverlay !== undefined || updates.clipPointsEnabled !== undefined || updates.picPointsEnabled !== undefined;

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    const executeSave = async () => {
      saveTimeoutRef.current = null;
      lastLocalEditTimeRef.current = Date.now();
      const settingsToSave = latestMergedSettingsRef.current || mergedSettings;
      setToast({ type: 'saving', message: 'Saving settings...' });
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
          const errorText = await res.text();
          console.error('Save settings failed:', res.status, errorText);
          throw new Error(`HTTP ${res.status}: ${errorText}`);
        }

        lastLocalEditTimeRef.current = Date.now();
        if (typeof window !== 'undefined') {
          localStorage.setItem('overlay_settings_backup', JSON.stringify(settingsToSave));
        }
        setToast({ type: 'saved', message: 'Settings saved!' });
        setSyncStatus('connected');
        setTimeout(() => setToast(null), 2000);
      } catch (error) {
        console.error('Save settings error:', error);
        setToast({ type: 'error', message: `Failed to save settings: ${error instanceof Error ? error.message : 'Unknown error'}` });
        setSyncStatus('disconnected');
        setTimeout(() => setToast(null), 5000);
      }
    };

    if (isInstantSaveKey) {
      executeSave();
    } else {
      saveTimeoutRef.current = setTimeout(executeSave, 300);
    }
  }, [settings, router]);

  useEffect(() => {
    if (activeCoordFieldRef.current !== 'destLat') {
      setDestLatInput(settings.destinationLat !== undefined ? String(settings.destinationLat) : '25.7617');
    }
    if (activeCoordFieldRef.current !== 'destLon') {
      setDestLonInput(settings.destinationLon !== undefined ? String(settings.destinationLon) : '-80.1918');
    }
    if (activeCoordFieldRef.current !== 'startLat') {
      setStartLatInput(settings.startLat != null ? String(settings.startLat) : '');
    }
    if (activeCoordFieldRef.current !== 'startLon') {
      setStartLonInput(settings.startLon != null ? String(settings.startLon) : '');
    }
  }, [settings.destinationLat, settings.destinationLon, settings.startLat, settings.startLon]);

  useEffect(() => {
    return () => {
      if (testFillTimerRef.current) clearInterval(testFillTimerRef.current);
      if (testFillResetTimerRef.current) clearTimeout(testFillResetTimerRef.current);
    };
  }, []);

  const handleSearchDestination = useCallback(async () => {
    const query = destSearchQuery.trim();
    if (!query) return;
    setIsSearchingDest(true);
    setDestSearchError('');
    try {
      let mapped: Array<{ displayName: string; shortName: string; lat: number; lon: number }> = [];
      if (API_KEYS.LOCATIONIQ) {
        const res = await fetch(
          `https://us1.locationiq.com/v1/search?key=${encodeURIComponent(API_KEYS.LOCATIONIQ)}&q=${encodeURIComponent(query)}&format=json&limit=5`
        );
        if (res.ok) {
          const rows = await res.json();
          if (Array.isArray(rows)) {
            mapped = rows
              .filter((r: any) => r?.lat && r?.lon)
              .map((r: any) => {
                const full = String(r.display_name || query);
                return {
                  displayName: full,
                  shortName: full.split(',')[0].trim() || query,
                  lat: parseFloat(r.lat),
                  lon: parseFloat(r.lon),
                };
              });
          }
        }
      }
      if (mapped.length === 0) {
        const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=5`);
        if (res.ok) {
          const data = await res.json();
          const features = Array.isArray(data?.features) ? data.features : [];
          mapped = features
            .filter((f: any) => Array.isArray(f?.geometry?.coordinates))
            .map((f: any) => {
              const p = f.properties || {};
              const nameParts = [p.name, p.city || p.town || p.village, p.state, p.country].filter(Boolean);
              return {
                displayName: nameParts.join(', ') || query,
                shortName: String(p.name || p.city || query),
                lat: Number(f.geometry.coordinates[1]),
                lon: Number(f.geometry.coordinates[0]),
              };
            });
        }
      }
      if (mapped.length === 0) {
        setDestSearchError('No matching places found. Try including a city/state or paste Google Maps coords.');
      }
      setDestSearchResults(mapped);
    } catch {
      setDestSearchError('Search failed. Check your connection or paste Google Maps coords below.');
    } finally {
      setIsSearchingDest(false);
    }
  }, [destSearchQuery]);

  const runTestFillAnimation = useCallback(() => {
    if (isTestingFillAnimation) return;
    if (testFillTimerRef.current) clearInterval(testFillTimerRef.current);
    if (testFillResetTimerRef.current) clearTimeout(testFillResetTimerRef.current);

    setIsTestingFillAnimation(true);
    setLocalTestFillProgress(0);

    const steps = 20;
    let currentStep = 0;

    testFillTimerRef.current = setInterval(() => {
      currentStep++;
      const pct = Math.round((currentStep / steps) * 100);
      setLocalTestFillProgress(pct);

      if (currentStep >= steps) {
        if (testFillTimerRef.current) {
          clearInterval(testFillTimerRef.current);
          testFillTimerRef.current = null;
        }
        testFillResetTimerRef.current = setTimeout(() => {
          setLocalTestFillProgress(null);
          setIsTestingFillAnimation(false);
          testFillResetTimerRef.current = null;
        }, 1500);
      }
    }, 250);
  }, [isTestingFillAnimation]);

  const [countdownDemoBurst, setCountdownDemoBurst] = useState<CountdownAddEvent | null>(null);
  const [countdownCustomMin, setCountdownCustomMin] = useState<number>(5);
  const [countdownCustomSec, setCountdownCustomSec] = useState<number>(0);
  const [countdownActionBusy, setCountdownActionBusy] = useState<boolean>(false);
  const [countdownNowMs, setCountdownNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!settings.countdownIsRunning) return;
    const immediate = setTimeout(() => setCountdownNowMs(Date.now()), 0);
    const interval = setInterval(() => setCountdownNowMs(Date.now()), 500);
    return () => {
      clearTimeout(immediate);
      clearInterval(interval);
    };
  }, [
    settings.countdownIsRunning,
    settings.countdownEndTimestamp,
    settings.countdownPausedRemainingMs,
    settings.countdownStartSeconds,
  ]);

  const countdownLiveSec = getCountdownDisplaySeconds(settings, countdownNowMs);

  const handleCountdownAction = useCallback(async (payload: {
    action: 'start' | 'pause' | 'reset' | 'add';
    seconds?: number;
    source?: 'manual' | 'sub' | 'donation' | 'cheer';
    username?: string;
    label?: string;
    startSeconds?: number;
  }) => {
    if (countdownActionBusy) return;
    setCountdownActionBusy(true);
    try {
      const res = await authenticatedFetch('/api/countdown', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.countdownState) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }
      const nextSettings = {
        ...(settingsRef.current || settings),
        ...json.countdownState,
      } as OverlaySettings;
      setSettings(nextSettings);
      settingsRef.current = nextSettings;
      latestMergedSettingsRef.current = nextSettings;
      lastLocalEditTimeRef.current = Date.now();
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        try {
          const bc = new BroadcastChannel('overlay_settings_sync');
          bc.postMessage(nextSettings);
          bc.close();
        } catch {}
      }
    } catch (err) {
      setToast({
        type: 'error',
        message: `Countdown update failed: ${err instanceof Error ? err.message : 'Unknown error'}`,
      });
      setTimeout(() => setToast(null), 3500);
    } finally {
      setCountdownActionBusy(false);
    }
  }, [countdownActionBusy, settings]);

  const triggerCountdownPreviewBurst = useCallback((source: 'manual' | 'sub' | 'donation') => {
    const subSec = settings.countdownSubSeconds ?? 60;
    const donoSec = Math.max(1, computeDonationAddedSeconds({ ...settings, showCountdown: true, countdownAddOnDonation: true }, 5) || (settings.countdownDonoSeconds ?? 30));
    const sec = source === 'sub' ? (subSec > 0 ? subSec : 60) : source === 'donation' ? donoSec : 60;
    setCountdownDemoBurst({
      id: `demo_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      seconds: sec,
      source,
      username: source === 'sub' ? 'ViewerPro' : source === 'donation' ? 'Supporter99' : undefined,
      label: source === 'sub' ? 'Tier 1 Sub' : source === 'donation' ? '$5.00' : 'Added',
      timestamp: Date.now(),
    });
  }, [settings]);

  // Debounced custom location handler
  const handleCustomLocationChange = useCallback((value: string) => {
    setCustomLocationInput(value);

    // Clear existing timeout
    if (customLocationTimeoutRef.current) {
      clearTimeout(customLocationTimeoutRef.current);
    }

    // Set new timeout to save after 1 second of no typing
    customLocationTimeoutRef.current = setTimeout(() => {
      handleSettingsChange({ customLocation: value });
    }, 1000);
  }, [handleSettingsChange]);

  // Cleanup timeout on unmount
  useEffect(() => {
    return () => {
      if (customLocationTimeoutRef.current) {
        clearTimeout(customLocationTimeoutRef.current);
      }
    };
  }, []);

  // Sync custom location input with settings when they change
  useEffect(() => {
    setCustomLocationInput(settings.customLocation || '');
  }, [settings.customLocation]);


  const syncFromTwitch = useCallback(async (silent = false) => {
    const clientId = API_KEYS.TWITCH_CLIENT_ID;
    if (!settings.twitchToken || !settings.twitchBroadcasterId) {
      if (!silent) {
        setToast({ type: 'error', message: 'Please connect to Twitch first.' });
        setTimeout(() => setToast(null), 3000);
      }
      return;
    }
    
    if (!silent) {
      setToast({ type: 'saving', message: 'Syncing from Twitch...' });
    }
    
    try {
      const result = await fetchTwitchSubPoints(settings.twitchBroadcasterId, settings.twitchToken, clientId);
      const subTotal = typeof result.total === 'number' ? result.total : (result.points ?? 0);
      const prevTotal = settings.totalSubCurrent ?? 0;

      if (subTotal !== settings.totalSubCurrent) {
        const reconciledTodos = subTotal < prevTotal
          ? reconcileTodoBaselinesOnTotalDrop(settingsRef.current?.todos ?? settings.todos, prevTotal, subTotal)
          : null;
        handleSettingsChange({
          totalSubCurrent: subTotal,
          ...(reconciledTodos ? { todos: reconciledTodos } : {}),
        });
      }
      
      if (!silent) {
        setToast({ type: 'saved', message: `Synced successfully! Found ${subTotal} subscribers.` });
        setTimeout(() => setToast(null), 3000);
      }
    } catch (error) {
      console.error('Twitch sync error:', error);
      if (!silent) {
        setToast({ type: 'error', message: `Sync failed: ${error instanceof Error ? error.message : 'Unknown error'}` });
        setTimeout(() => setToast(null), 5000);
      }
    }
  }, [settings.twitchToken, settings.twitchBroadcasterId, settings.totalSubCurrent, handleSettingsChange]);

  // Auto-sync Twitch when token changes (safely and silently on reload)
  useEffect(() => {
    if (settings.twitchToken && settings.twitchBroadcasterId) {
      if (lastSyncedToken.current !== settings.twitchToken) {
        lastSyncedToken.current = settings.twitchToken;
        syncFromTwitch(true);
      }
    }
  }, [settings.twitchToken, settings.twitchBroadcasterId, syncFromTwitch]);

  const openPreview = () => {
    window.open('/overlay', '_blank');
  };

  const openFullMap = () => {
    window.open('/map', '_blank');
  };

  const copyFullMapLink = () => {
    const url = `${window.location.origin}/map`;
    navigator.clipboard.writeText(url);
    setToast({ type: 'saved', message: '📋 Full Map OBS link copied to clipboard!' });
    setTimeout(() => setToast(null), 3000);
  };

  // Sync OBS settings on load
  useEffect(() => {
    if (settings.obsWebsocketUrl) {
      setObsUrlInput(settings.obsWebsocketUrl);
    }
    if (settings.obsWebsocketPassword) {
      setObsPasswordInput(settings.obsWebsocketPassword);
    }
  }, [settings.obsWebsocketUrl, settings.obsWebsocketPassword]);

  // OBS Connect Function
  const connectToOBS = async () => {
    // Always tear down the old instance before creating a fresh one.
    // Reusing a stale OBSWebSocket whose socket already closed triggers
    // the internal onclose handler on the dead socket — call stack error.
    if (obsRef.current) {
      try { obsRef.current.removeAllListeners(); } catch { /* ignore */ }
      try { await obsRef.current.disconnect(); } catch { /* ignore */ }
      obsRef.current = null;
    }

    const obs = new OBSWebSocket();
    // Register listeners BEFORE connecting so onclose is always handled.
    obs.on('ConnectionClosed', () => { setObsStatus('disconnected'); setIsStreaming(false); });
    obs.on('ConnectionError', () => { setObsStatus('disconnected'); setIsStreaming(false); });
    obs.on('CurrentProgramSceneChanged', (data) => {
      setObsCurrentScene(data.sceneName);
    });
    obs.on('SceneListChanged', (data) => {
      setObsScenes(data.scenes.map((s: any) => ({ sceneName: s.sceneName as string })));
    });
    obs.on('StreamStateChanged' as any, (data: any) => {
      const isLive = Boolean(data.outputActive);
      setIsStreaming(isLive);
    });
    obsRef.current = obs;

    setObsStatus('connecting');
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const connectPromise = obs.connect(obsUrlInput, obsPasswordInput || undefined);
      connectPromise.catch(() => {});
      const timeoutPromise = new Promise((_, reject) => {
        connectTimer = setTimeout(() => reject(new Error("Connection timed out after 5 seconds. Check your IP/DDNS, port forwarding, and firewall.")), 5000);
      });
      await Promise.race([connectPromise, timeoutPromise]);
      if (connectTimer) clearTimeout(connectTimer);
      setObsStatus('connected');
      setObsErrorLog(null);
      try {
        const data = await obs.call('GetSceneList');
        setObsScenes(data.scenes.map((s: any) => ({ sceneName: s.sceneName as string })));
        setObsCurrentScene(data.currentProgramSceneName);
      } catch (err: any) {
        console.warn("Failed to fetch scenes", err?.message || err);
      }
      // Fetch initial stream status
      try {
        const streamStatus = await obs.call('GetStreamStatus' as any) as any;
        setIsStreaming(Boolean(streamStatus?.outputActive));
      } catch (err) {
        // Older OBS versions may not support this
      }
      // Save the settings if connection is successful
      handleSettingsChange({
        obsWebsocketUrl: obsUrlInput,
        obsWebsocketPassword: obsPasswordInput
      });
      setToast({ type: 'saved', message: 'Connected to OBS successfully!' });
      setTimeout(() => setToast(null), 2000);
    } catch (error: any) {
      if (connectTimer) clearTimeout(connectTimer);
      if (obsRef.current === obs) {
        await disconnectObsSafely(obs);
        obsRef.current = null;
      }
      console.warn('OBS Connection Error:', formatObsError(error));
      setObsStatus('disconnected');
      setObsErrorLog(formatObsError(error) || 'Unknown connection error');
      setToast({ type: 'error', message: 'Failed to connect to OBS.' });
      setTimeout(() => setToast(null), 3000);
    }
  };

  // OBS Disconnect Function
  const disconnectFromOBS = async () => {
    if (obsRef.current) {
      try { obsRef.current.removeAllListeners(); } catch { /* ignore */ }
      try { await obsRef.current.disconnect(); } catch { /* ignore */ }
      obsRef.current = null;
    }
    setObsStatus('disconnected');
    setIsStreaming(false);
    setObsScenes([]);
    setObsCurrentScene('');
  };

  const postTwitchAnnouncement = async (message: string, color: 'primary' | 'blue' | 'green' | 'orange' | 'purple' = 'primary') => {
    const broadcasterId = settings.twitchBroadcasterId;
    const token = settings.twitchToken;
    if (!broadcasterId || !token) return;
    try {
      const clientId = API_KEYS.TWITCH_CLIENT_ID;
      await fetch('/api/twitch-announcement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ broadcasterId, token, clientId, message, color })
      });
    } catch (err) {
      console.error('Failed to post Twitch chat announcement:', err);
    }
  };

  // OBS Stream Control Commands (!start and !end)
  const triggerObsStreamCommand = async (action: 'start' | 'stop') => {
    if (settingsRef.current.obsStreamCommandsEnabled !== true) {
      setToast({ type: 'error', message: '⚠️ Stream commands (!start & !end) are disabled in settings.' });
      return;
    }

    setIsStreamingToggling(true);
    try {
      let executedLocally = false;
      let localError = '';

      // Step 1: Try existing active OBS WebSocket connection in Admin Panel
      if (obsStatus === 'connected' && obsRef.current) {
        const localRes = await safeObsStreamControlResult(obsRef.current, action);
        if (localRes.success) {
          executedLocally = true;
        } else {
          localError = localRes.error || '';
          console.warn(`Direct OBS WebSocket command returned error: ${localError}. Trying on-demand connection...`);
        }
      }

      // Step 2: Try on-demand direct connection to local OBS (ws://127.0.0.1:4455)
      if (!executedLocally) {
        try {
          const targetUrl = obsUrlInput || settings.obsWebsocketUrl || 'ws://127.0.0.1:4455';
          const targetPass = obsPasswordInput || settings.obsWebsocketPassword || '';
          const onDemandRes = await withTempObsConnection(
            OBSWebSocket,
            { url: targetUrl, port: settings.obsWebsocketPort || 4455, password: targetPass, timeoutMs: 2500 },
            (tempObs) => safeObsStreamControlResult(tempObs, action)
          );

          if (onDemandRes.success) {
            executedLocally = true;
          } else if (onDemandRes.error) {
            localError = onDemandRes.error;
          }
        } catch (onDemandErr: any) {
          if (!localError) {
            localError = formatObsError(onDemandErr);
          }
        }
      }

      if (executedLocally) {
        setIsStreaming(action === 'start');
        const msg = action === 'start' ? '▶ Command !start executed! OBS Stream starting...' : '🔴 Command !end executed! OBS Stream stopping...';
        setToast({ type: 'saved', message: msg });
        postTwitchAnnouncement(action === 'start' ? '▶ OBS Stream Started! 🚀' : '🔴 OBS Stream Ended! 🛑', action === 'start' ? 'green' : 'primary');
      } else {
        // Step 3: Send cloud signal via API route / save-settings
        const res = await fetch('/api/obs-stream-control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            obsUrl: obsUrlInput || settings.obsWebsocketUrl,
            obsPassword: obsPasswordInput || settings.obsWebsocketPassword
          })
        });
        const data = await res.json();
        if (data.success) {
          setIsStreaming(action === 'start');
          setToast({
            type: 'saved',
            message: localError
              ? `⚠️ Direct OBS: ${localError}. Command signal sent to OBS Overlay...`
              : (action === 'start' ? '▶ Command !start sent! Stream starting via OBS Overlay...' : '🔴 Command !end sent! Stream stopping via OBS Overlay...')
          });
          postTwitchAnnouncement(action === 'start' ? '▶ OBS Stream Started! 🚀' : '🔴 OBS Stream Ended! 🛑', action === 'start' ? 'green' : 'primary');
        } else {
          const errMsg = data.error || localError || 'Failed to trigger OBS';
          setToast({ type: 'error', message: `Command !${action} error: ${errMsg}` });
          postTwitchAnnouncement(action === 'start' ? `❌ Failed to start stream: ${errMsg}` : `❌ Failed to stop stream: ${errMsg}`, 'orange');
        }
      }
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      setToast({ type: 'error', message: `Command !${action} error: ${errMsg}` });
      postTwitchAnnouncement(action === 'start' ? `❌ Failed to start stream: ${errMsg}` : `❌ Failed to stop stream: ${errMsg}`, 'orange');
    } finally {
      setIsStreamingToggling(false);
      setTimeout(() => setToast(null), 4000);
    }
  };

  // OBS Refresh Command (!refresh) - switches to refresh scene and back to live
  const triggerObsRefreshCommand = async () => {
    if (settingsRef.current.obsStreamCommandsEnabled !== true) {
      setToast({ type: 'error', message: '⚠️ Stream commands (!start, !end & !refresh) are disabled in settings.' });
      return;
    }

    const refreshScene = settings.obsRefreshSceneName || 'refresh';
    const liveScene = settings.obsLiveSceneName || 'live';

    setToast({ type: 'saving', message: `🔄 Refreshing stream feed: switching to "${refreshScene}"...` });

    try {
      let cycleRes: { success: boolean; error?: string } = { success: false };

      if (obsStatus === 'connected' && obsRef.current) {
        cycleRes = await safeObsRefreshCycle(obsRef.current, refreshScene, liveScene, 6000, {
          isLiveBitrate: isStreaming
        });
      }

      if (!cycleRes.success && !cycleRes.error) {
        try {
          const targetUrl = obsUrlInput || settings.obsWebsocketUrl || 'ws://127.0.0.1:4455';
          const targetPass = obsPasswordInput || settings.obsWebsocketPassword || '';
          cycleRes = await withTempObsConnection(
            OBSWebSocket,
            { url: targetUrl, port: settings.obsWebsocketPort || 4455, password: targetPass, timeoutMs: 2500 },
            (tempObs) =>
              safeObsRefreshCycle(tempObs, refreshScene, liveScene, 6000, {
                isLiveBitrate: isStreaming
              })
          );
        } catch (onDemandErr: any) {
          cycleRes = { success: false, error: formatObsError(onDemandErr) };
        }
      }

      if (!cycleRes.success && !cycleRes.error) {
        const res = await fetch('/api/obs-stream-control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'refresh',
            obsUrl: obsUrlInput || settings.obsWebsocketUrl,
            obsPassword: obsPasswordInput || settings.obsWebsocketPassword
          })
        });
        const data = await res.json();
        if (data.success) {
          cycleRes = { success: true };
        } else {
          cycleRes = { success: false, error: data.error };
        }
      }

      if (cycleRes.success) {
        setToast({ type: 'saved', message: `✅ Stream feed refreshed! Back to "${liveScene}".` });
        postTwitchAnnouncement(`✅ Stream feed refreshed & back Live! 🚀`, 'green');
      } else {
        const errMsg = cycleRes.error || '⚠️ Cannot refresh: Stream must be LIVE and on the Live scene.';
        setToast({ type: 'error', message: errMsg });
        postTwitchAnnouncement(errMsg, 'orange');
      }
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      setToast({ type: 'error', message: `Command !refresh error: ${errMsg}` });
      postTwitchAnnouncement(`❌ Failed to refresh stream feed: ${errMsg}`, 'orange');
    } finally {
      setTimeout(() => setToast(null), 5000);
    }
  };

  // ===== TWITCH IRC CHAT LISTENER FOR ADMIN PANEL =====
  const [twitchIrcStatus, setTwitchIrcStatus] = useState<'connected' | 'disconnected'>('disconnected');

  useEffect(() => {
    const channelName = (settings.twitchUsername || '').toLowerCase().trim();
    if (!channelName) {
      setTwitchIrcStatus('disconnected');
      return;
    }

    let ws: WebSocket | null = null;
    let isCleanedUp = false;

    const connectIRC = () => {
      if (isCleanedUp) return;
      try {
        ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
      } catch (e) {
        return;
      }

      ws.onopen = () => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        const anonNick = `justinfan${Math.floor(10000 + Math.random() * 90000)}`;
        ws.send(`NICK ${anonNick}`);
        ws.send(`JOIN #${channelName}`);
        setTwitchIrcStatus('connected');
      };

      ws.onmessage = (event) => {
        const raw = String(event.data || '');

        if (raw.startsWith('PING')) {
          ws?.send('PONG :tmi.twitch.tv');
          return;
        }

        if (raw.includes('PRIVMSG')) {
          const match = raw.match(/PRIVMSG #[^ ]+ :(.*)/);
          if (match && match[1]) {
            const chatText = match[1].trim();
            const lowerText = chatText.toLowerCase().trim();

            const userMatch = raw.match(/:([^!]+)![^@]+@/);
            const senderUser = userMatch ? userMatch[1].toLowerCase() : '';
            const isBroadcaster = /badges=[^;]*broadcaster\//i.test(raw) || (channelName && senderUser === channelName);
            const isMod = raw.includes('mod=1') || /badges=[^;]*moderator\//i.test(raw);
            const isVip = /badges=[^;]*vip\//i.test(raw);

            const currentSettings = settingsRef.current;
            const permBroadcaster = currentSettings.shoutoutPermBroadcaster ?? true;
            const permMods = currentSettings.shoutoutPermMods ?? true;
            const permVips = currentSettings.shoutoutPermVips ?? false;
            const permEveryone = currentSettings.shoutoutPermEveryone ?? false;

            const isAllowed = permEveryone ||
              (permBroadcaster && isBroadcaster) ||
              (permMods && isMod) ||
              (permVips && isVip);

            // Stream commands (!start, !end, !refresh) are exclusively handled by the OBS Overlay (/overlay)
            // to avoid duplicate scene switches and duplicate Twitch chat replies.
          }
        }
      };

      ws.onclose = () => {
        setTwitchIrcStatus('disconnected');
        if (!isCleanedUp) {
          setTimeout(connectIRC, 5000);
        }
      };
    };

    connectIRC();

    return () => {
      isCleanedUp = true;
      if (ws) {
        try { ws.close(); } catch {}
      }
    };
  }, [settings.twitchUsername, settings.shoutoutPermBroadcaster, settings.shoutoutPermMods, settings.shoutoutPermVips, settings.shoutoutPermEveryone]);

  // ===== OBS AUTO-SWITCH BACKEND INTEGRATION =====
  const [autoSwitchStatus, setAutoSwitchStatus] = useState<string>('Idle');

  useEffect(() => {
    // Cloud deployments delegate auto-switch directly to the OBS overlay client; only local servers run this loop
    const isLocalHost =
      typeof window !== 'undefined' &&
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
    if (!isLocalHost) return;

    // 1. Tell backend to start or stop when the toggle changes
    if (settings.obsAutoSwitchSceneToggle && settings.obsWebsocketUrl) {
      fetch('/api/auto-switch-service', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start', settings })
      }).catch(() => {});
    } else {
      fetch('/api/auto-switch-service', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'stop' })
      }).catch(() => {});
    }
  }, [settings.obsAutoSwitchSceneToggle, settings.obsWebsocketUrl, settings.obsLiveSceneName, settings.obsOfflineSceneName, settings.belaboxPublisherKey]);

  useEffect(() => {
    // Continuous Belabox Bitrate Detection (Runs independently of OBS WebSocket connection)
    let isActive = true;
    let timer: NodeJS.Timeout;
    let lastAutoSwitchState: 'live' | 'offline' | null = null;
    let consecutiveOfflineCount = 0;

    const pollBitrateAndAutoSwitch = async () => {
      if (!isActive) return;

      const rawKey = (settings.belaboxPublisherKey || '').trim();
      const statsUrl = rawKey
        ? (rawKey.startsWith('http') ? rawKey : `https://stats.srt.belabox.net/${rawKey}`)
        : (settings.belaboxUrl || '');

      if (statsUrl) {
        try {
          const stats = await fetchBitrateStats(statsUrl, '');
          if (isActive && stats !== null && typeof stats.bitrateKbps === 'number') {
            const isLive = stats.bitrateKbps > 0;

            if (isLive) {
              consecutiveOfflineCount = 0;
              setDetectedLiveBitrate(stats.bitrateKbps);
              setIsStreaming(true);

              // Report status (scene switching is handled by dedicated NOALBS engine)
              if (obsStatus === 'connected') {
                setAutoSwitchStatus(`✅ OBS Connected (LIVE ${stats.bitrateKbps} kbps) → Scene: "${obsCurrentScene || settings.obsLiveSceneName || 'live'}"`);
              } else {
                setAutoSwitchStatus(`🟢 Stream is LIVE (${stats.bitrateKbps} kbps from Belabox)`);
              }
            } else {
              consecutiveOfflineCount++;
              // Require at least 2 consecutive confirmed 0 kbps checks before flipping to offline
              if (consecutiveOfflineCount >= 2) {
                setDetectedLiveBitrate(0);
                setIsStreaming(false);

                if (obsStatus === 'connected') {
                  setAutoSwitchStatus(`🔴 OBS Connected (OFFLINE) → Scene: "${obsCurrentScene || settings.obsOfflineSceneName || 'offline'}"`);
                } else {
                  setAutoSwitchStatus('⚪ Stream is OFFLINE (0 kbps from Belabox)');
                }
              } else {
                setAutoSwitchStatus(`⏳ Verifying stream health (${consecutiveOfflineCount}/2)...`);
              }
            }
          }
        } catch (e) {
          console.warn('Bitrate poll error:', e);
          setAutoSwitchStatus('⚠️ Error checking bitrate from Belabox');
        }
      } else {
        setAutoSwitchStatus('⚠️ Enter Belabox Publisher Key in Settings to detect bitrate');
      }

      if (isActive) {
        const hidden = typeof document !== 'undefined' && document.hidden;
        const intervalSec = settings.bitrateUpdateInterval && settings.bitrateUpdateInterval >= 2
          ? (hidden ? Math.max(30, settings.bitrateUpdateInterval * 3) : Math.max(10, settings.bitrateUpdateInterval))
          : (hidden ? 30 : 10);
        timer = setTimeout(pollBitrateAndAutoSwitch, intervalSec * 1000);
      }
    };

    pollBitrateAndAutoSwitch();

    return () => {
      isActive = false;
      if (timer) clearTimeout(timer);
    };
  }, [
    settings.belaboxPublisherKey,
    settings.belaboxUrl,
    settings.bitrateUpdateInterval,
    settings.obsAutoSwitchSceneToggle,
    settings.obsLiveSceneName,
    settings.obsOfflineSceneName,
    obsStatus,
    obsCurrentScene
  ]);
  // ===== END OBS AUTO-SWITCH BACKEND INTEGRATION =====




  // Simple Radio Group Component
  const RadioGroup = ({
    options,
    value,
    onChange
  }: {
    options: { value: string; label: string; icon: string; description?: string }[];
    value: string;
    onChange: (value: string) => void;
  }) => (
    <div className="radio-group segmented" role="radiogroup">
      {options.map((option) => (
        <button
          key={option.value}
          className={`radio-option ${value === option.value ? 'active' : ''}`}
          onClick={() => onChange(option.value)}
          role="radio"
          aria-checked={value === option.value}
          aria-label={option.label}
          type="button"
          tabIndex={0}
        >
          <span className="radio-icon" aria-hidden="true">{option.icon}</span>
          <div className="radio-content">
            <span className="radio-label">{option.label}</span>
            {option.description && (
              <span className="radio-description">{option.description}</span>
            )}
          </div>
        </button>
      ))}
    </div>
  );

  // Show loading screen while checking authentication or loading settings
  if (!isAuthenticated || isLoading) return (
    <div className="admin-page">
      <div className="loading-screen">
        <div className="loading-content">
          <div className="loading-icon">🎮</div>
          <div className="loading-text">
            {!isAuthenticated ? 'Checking authentication...' : 'Loading settings...'}
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="admin-page page-enter-animation">
      {/* Cool Portal Transition Overlay to Settings */}
      {isNavigatingToSettings && (
        <div className="page-transition-portal">
          <div className="portal-laser-bar" />
          <div className="portal-content-loader">
            <span className="portal-gear-large">⚙️</span>
            <div className="portal-text">Loading Overlay Settings...</div>
          </div>
        </div>
      )}

      {/* Header */}
      <header className="header">
        <div className="header-content">
          <div className="header-title">
            <span className="title-icon">🎮</span>
            <h1>Overlay Admin</h1>
            <div className={`sync-status ${syncStatus}`} title={`Database: ${syncStatus}`}>
              {syncStatus === 'connected' && '🟢 Auto-saved'}
              {syncStatus === 'syncing' && '🟡 Saving...'}
              {syncStatus === 'disconnected' && '🔴 Offline'}
            </div>
          </div>
          <div className="header-actions">
            <button
              className={`btn-settings-nav ${isNavigatingToSettings ? 'navigating' : ''}`}
              onClick={handleGoToSettings}
              title="Open Overlay Configuration & Intervals Settings Webpage"
            >
              <span className="settings-gear-icon">⚙️</span>
              <span>Settings</span>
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
            <button className="btn btn-primary" onClick={openPreview} title="Preview full stream overlay (/overlay)">
              👁️ Preview
            </button>
            <button
              className="btn btn-secondary"
              onClick={async () => {
                try {
                  await fetch('/api/logout', { method: 'GET', credentials: 'include' });
                  router.push('/login');
                } catch (error) {
                  console.error('Logout error:', error);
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
        <div className={`toast toast-${toast.type}`}>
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

      {/* Main Content */}
      <main className="main-content">
        <AdminShell
          categories={adminCategories}
          sections={adminSections}
          activeCategory={activeCategory}
          onSelectCategory={setActiveCategory}
          searchQuery={sectionSearch}
          onSearchChange={setSectionSearch}
          showActiveOnly={showActiveOnly}
          onToggleActiveOnly={() => setShowActiveOnly((v) => !v)}
          supportsActiveFilter={true}
          onExpandAll={expandAllSections}
          onCollapseAll={collapseAllSections}
          onJumpToSection={jumpToSection}
          visibleCount={visibleSectionsCount}
          overviewBanner={
            <div className="admin-overview-card">
              <div className="admin-overview-top">
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
                  <span style={{ fontSize: '1.6rem', flexShrink: 0 }}>🎛️</span>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '1rem', color: '#f8fafc', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span>Overlay Workspace</span>
                      <span style={{ fontSize: '0.74rem', padding: '2px 8px', borderRadius: '999px', background: 'rgba(34, 197, 94, 0.16)', color: '#86efac', border: '1px solid rgba(74, 222, 128, 0.35)' }}>
                        {adminSections.filter((s) => s.isActive).length} Active Modules
                      </span>
                    </div>
                    <div style={{ fontSize: '0.8rem', opacity: 0.72, color: '#cbd5e1', marginTop: '2px' }}>
                      Filter by category, jump to any module, or copy your OBS Browser Source link.
                    </div>
                  </div>
                </div>
                <div className="admin-overview-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => router.push('/low-bitrate')}
                    style={{
                      background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                      color: '#000',
                      fontWeight: 'bold',
                      padding: '8px 14px',
                      minHeight: '38px',
                    }}
                  >
                    ⚡ Switcher Studio
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      const url = `${window.location.origin}/overlay`;
                      navigator.clipboard.writeText(url);
                      setToast({ type: 'saved', message: '📋 Overlay OBS link copied to clipboard!' });
                      setTimeout(() => setToast(null), 2500);
                    }}
                    style={{ padding: '8px 14px', minHeight: '38px', fontWeight: 600 }}
                  >
                    📋 Copy OBS URL
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => window.open('/map', '_blank')}
                    style={{ padding: '8px 14px', minHeight: '38px', fontWeight: 600 }}
                  >
                    🗺️ Full Map
                  </button>
                </div>
              </div>

              <div className="admin-active-pills">
                <span style={{ fontSize: '0.73rem', opacity: 0.55, marginRight: '2px' }}>Quick Jump:</span>
                {adminSections
                  .filter((s) => s.isActive !== undefined)
                  .map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`admin-active-chip ${s.isActive ? 'is-on' : ''}`}
                      onClick={() => jumpToSection(s.id)}
                      title={`Jump to ${s.title}`}
                    >
                      <span>{s.icon}</span>
                      <span>{s.title}</span>
                    </button>
                  ))}
              </div>
            </div>
          }
          emptyState={
            <div className="settings-section" style={{ textAlign: 'center', padding: '2.5rem 1.25rem' }}>
              <div style={{ fontSize: '2rem', marginBottom: '8px' }}>🔍</div>
              <div style={{ fontSize: '1.05rem', fontWeight: 600, marginBottom: '6px' }}>No matching sections</div>
              <p style={{ opacity: 0.7, fontSize: '0.88rem', marginBottom: '16px' }}>
                Try clearing your search or switching back to All Sections.
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setActiveCategory('all');
                  setSectionSearch('');
                  setShowActiveOnly(false);
                }}
              >
                Show All Sections
              </button>
            </div>
          }
        >
        <div className="settings-container">

          {/* Global Styling & Fonts Section */}
          <CollapsibleSection
            id="global"
            title="Global Styling & Fonts"
            icon="🎨"
            hidden={!isSectionVisible('global')}
            isCollapsed={isSectionCollapsed('global')}
            onToggle={() => toggleSection('global')}
          >
            <div className="setting-group">
              <label className="group-label">Global Font</label>
              <RadioGroup
                value={settings.globalFont || 'default'}
                onChange={(value) => handleSettingsChange({ globalFont: value as string })}
                options={[
                  { value: 'default', label: 'Montserrat (Default)', icon: 'Aa' },
                  { value: 'inter', label: 'Inter (Clean)', icon: 'Aa' },
                  { value: 'teko', label: 'Teko (Condensed)', icon: 'Aa' },
                  { value: 'bangers', label: 'Bangers (Comic)', icon: 'Aa' },
                  { value: 'courier', label: 'Courier New (Retro)', icon: 'Aa' },
                  { value: 'comic', label: 'Comic Sans', icon: 'Aa' },
                ]}
              />
            </div>

            <div className="setting-group" style={{ marginTop: '20px' }}>
              <label className="group-label">Global Theme Style (Affects main overlay boxes)</label>
              <div className="select-container">
                <select
                  className="theme-select"
                  value={settings.globalTheme || 'default'}
                  onChange={(e) => handleSettingsChange({ globalTheme: e.target.value })}
                >
                  <option value="default">Modern Clean (Default)</option>
                  <option value="neon">Neon Cyberpunk</option>
                  <option value="retro">Retro Arcade</option>
                  <option value="bold">Bold Striped</option>
                  <option value="impact">Comic Impact</option>
                </select>
                <div className="select-arrow">▼</div>
              </div>
            </div>
          </CollapsibleSection>

          {/* Location, Time & Weather Section */}
          <CollapsibleSection
            id="location"
            title="Location, Time & Weather"
            icon="📍"
            hidden={!isSectionVisible('location')}
            headerRight={
              (() => {
                const masterOn = settings.showTimeWeatherLocation ?? true;
                if (!masterOn) {
                  return <span className="ltw-header-pill">Overlay Off</span>;
                }
                const activeParts: string[] = [];
                if (settings.locationDisplay !== 'hidden') activeParts.push('Location');
                if (settings.showTime ?? true) activeParts.push('Time');
                if (settings.showDate ?? true) activeParts.push('Date');
                if (settings.showWeather ?? false) activeParts.push('Weather');
                return (
                  <span className={`ltw-header-pill ${activeParts.length > 0 ? 'active' : ''}`}>
                    {activeParts.length > 0 ? activeParts.join(' · ') : 'Nothing shown'}
                  </span>
                );
              })()
            }
            isCollapsed={isSectionCollapsed('location')}
            onToggle={() => toggleSection('location')}
          >
            <div className="ltw-stack">
              {/* Master Bar Visibility */}
              <div className={`ltw-subcard ${(settings.showTimeWeatherLocation ?? true) ? 'master-on' : ''}`}>
                <div className="settings-toggle-row" style={{ background: 'transparent', border: 'none', padding: 0 }}>
                  <div className="ltw-row-info">
                    <div className="ltw-row-title">🕐 Show Time, Weather &amp; Location Bar</div>
                    <div className="ltw-row-desc">
                      Master switch for the entire top-left info overlay block (including its background card).
                    </div>
                  </div>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      checked={settings.showTimeWeatherLocation ?? true}
                      onChange={(e) => handleSettingsChange({ showTimeWeatherLocation: e.target.checked })}
                    />
                    <span className="slider"></span>
                  </label>
                </div>
              </div>

              {(settings.showTimeWeatherLocation ?? true) && (
                <>
                  {/* 1. Location Card */}
                  <div className="ltw-subcard">
                    <div className="ltw-subcard-header">
                      <h4 className="ltw-subcard-title">📍 Location</h4>
                      <span className="ltw-subcard-badge">{settings.locationDisplay || 'city'}</span>
                    </div>

                    <RadioGroup
                      value={settings.locationDisplay}
                      onChange={(value) => handleSettingsChange({ locationDisplay: value as LocationDisplayMode })}
                      options={[
                        { value: 'neighbourhood', label: 'Neighbourhood', icon: '🏘️' },
                        { value: 'city', label: 'City', icon: '🏙️' },
                        { value: 'state', label: 'State', icon: '🗺️' },
                        { value: 'country', label: 'Country', icon: '🌍' },
                        { value: 'custom', label: 'Custom', icon: '✏️' },
                        { value: 'hidden', label: 'Hidden', icon: '🚫' }
                      ]}
                    />

                    {settings.locationDisplay === 'hidden' && (
                      <div className="ltw-tip">
                        Location text is hidden — Time, Date, and Weather can still display independently below.
                      </div>
                    )}

                    {settings.locationDisplay === 'custom' && (
                      <div className="ltw-indented">
                        <div>
                          <label className="input-label">Custom Location Text</label>
                          <input
                            type="text"
                            value={customLocationInput}
                            onChange={(e) => handleCustomLocationChange(e.target.value)}
                            placeholder="Enter custom location (e.g., 'Tokyo, Japan' or 'Las Vegas Strip')"
                            className="text-input"
                            maxLength={50}
                          />
                        </div>
                        <div className="settings-toggle-row">
                          <div className="ltw-row-info">
                            <div className="ltw-row-title">🏴 Show Country Name &amp; Flag</div>
                            <div className="ltw-row-desc">Append your detected country name and flag after custom text.</div>
                          </div>
                          <label className="toggle-switch">
                            <input
                              type="checkbox"
                              checked={settings.showCountryName}
                              onChange={(e) => handleSettingsChange({ showCountryName: e.target.checked })}
                            />
                            <span className="slider"></span>
                          </label>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 2. Time & Date Card */}
                  <div className="ltw-subcard">
                    <div className="ltw-subcard-header">
                      <h4 className="ltw-subcard-title">🕒 Time &amp; Date</h4>
                    </div>

                    <div className="ltw-toggle-stack">
                      <div className="settings-toggle-row">
                        <div className="ltw-row-info">
                          <div className="ltw-row-title">🕒 Show Clock (Time)</div>
                          <div className="ltw-row-desc">Display the live local clock for your current location.</div>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            checked={settings.showTime ?? true}
                            onChange={(e) => handleSettingsChange({ showTime: e.target.checked })}
                          />
                          <span className="slider"></span>
                        </label>
                      </div>

                      <div className="settings-toggle-row">
                        <div className="ltw-row-info">
                          <div className="ltw-row-title">📅 Show Date</div>
                          <div className="ltw-row-desc">Display the current date alongside the clock.</div>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            checked={settings.showDate ?? true}
                            onChange={(e) => handleSettingsChange({ showDate: e.target.checked })}
                          />
                          <span className="slider"></span>
                        </label>
                      </div>
                    </div>
                  </div>

                  {/* 3. Weather Card */}
                  <div className="ltw-subcard">
                    <div className="ltw-subcard-header">
                      <h4 className="ltw-subcard-title">⛅ Weather</h4>
                      <span className="ltw-subcard-badge">{(settings.showWeather ?? false) ? 'Enabled' : 'Off'}</span>
                    </div>

                    <div className="settings-toggle-row">
                      <div className="ltw-row-info">
                        <div className="ltw-row-title">⛅ Show Temperature &amp; Weather</div>
                        <div className="ltw-row-desc">
                          Display live temperature and conditions (works even when Location is Hidden).
                        </div>
                      </div>
                      <label className="toggle-switch">
                        <input
                          type="checkbox"
                          checked={settings.showWeather ?? false}
                          onChange={(e) => handleSettingsChange({ showWeather: e.target.checked })}
                        />
                        <span className="slider"></span>
                      </label>
                    </div>

                    {settings.showWeather && (
                      <div className="ltw-indented">
                        <div>
                          <label className="group-label" style={{ marginBottom: '6px' }}>Condition Icon &amp; Text</label>
                          <RadioGroup
                            value={settings.weatherConditionDisplay || 'auto'}
                            onChange={(value) => handleSettingsChange({ weatherConditionDisplay: value as DisplayMode })}
                            options={[
                              { value: 'always', label: 'Always Show', icon: '👁️' },
                              { value: 'auto', label: 'Auto', icon: '🌧️', description: 'Rain, storms, snow, etc.' },
                              { value: 'hidden', label: 'Hidden', icon: '🚫' }
                            ]}
                          />
                        </div>

                        <div className="ltw-toggle-stack">
                          <div className="settings-toggle-row">
                            <div className="ltw-row-info">
                              <div className="ltw-row-title">🌡️ Show °F Only</div>
                              <div className="ltw-row-desc">Hide °C and show Fahrenheit only (turn off to display both).</div>
                            </div>
                            <label className="toggle-switch">
                              <input
                                type="checkbox"
                                checked={(settings.temperatureUnit ?? 'both') === 'F'}
                                onChange={(e) => handleSettingsChange({ temperatureUnit: e.target.checked ? 'F' : 'both' })}
                              />
                              <span className="slider"></span>
                            </label>
                          </div>

                          <div className="settings-toggle-row">
                            <div className="ltw-row-info">
                              <div className="ltw-row-title">⚠️ Show Weather Warnings</div>
                              <div className="ltw-row-desc">Official US NWS alerts plus live storm, high wind, dense fog &amp; extreme temp badges.</div>
                            </div>
                            <label className="toggle-switch">
                              <input
                                type="checkbox"
                                checked={settings.showWeatherWarnings ?? true}
                                onChange={(e) => handleSettingsChange({ showWeatherWarnings: e.target.checked })}
                              />
                              <span className="slider"></span>
                            </label>
                          </div>

                          {(settings.showWeatherWarnings ?? true) && (
                            <>
                              <div>
                                <label className="group-label" style={{ marginBottom: '6px' }}>Alert Sensitivity</label>
                                <RadioGroup
                                  value={settings.weatherWarningSensitivity || 'all'}
                                  onChange={(value) => handleSettingsChange({ weatherWarningSensitivity: value as 'all' | 'severe' })}
                                  options={[
                                    { value: 'all', label: 'All Alerts', icon: '⚠️', description: 'Storms, wind ≥35 mph, fog & 90°F+/32°F-' },
                                    { value: 'severe', label: 'Severe Only', icon: '🚨', description: 'Tornado, severe storms, ice & extreme temps' }
                                  ]}
                                />
                              </div>

                              <div className="settings-toggle-row">
                                <div className="ltw-row-info">
                                  <div className="ltw-row-title">
                                    🧪 Preview Sample Warning
                                    {settings.weatherWarningPreview && (
                                      <span className="ltw-subcard-badge" style={{ background: 'rgba(251, 146, 60, 0.2)', borderColor: 'rgba(251, 146, 60, 0.5)', color: '#fdba74' }}>
                                        Preview Active
                                      </span>
                                    )}
                                  </div>
                                  <div className="ltw-row-desc">Temporarily display sample storm &amp; heat badges on OBS to check appearance and sizing.</div>
                                </div>
                                <label className="toggle-switch">
                                  <input
                                    type="checkbox"
                                    checked={settings.weatherWarningPreview ?? false}
                                    onChange={(e) => handleSettingsChange({ weatherWarningPreview: e.target.checked })}
                                  />
                                  <span className="slider"></span>
                                </label>
                              </div>
                            </>
                          )}
                        </div>

                        <div className="ltw-scale-box">
                          <div className="ltw-scale-header">
                            <div>
                              <div className="ltw-row-title">🔍 Weather Size Scale</div>
                              <div className="ltw-row-desc">Resize temperature, conditions, and warnings independently from Time &amp; Location.</div>
                            </div>
                            <div className="ltw-scale-actions">
                              {Math.round((settings.weatherScale ?? 1.0) * 100) !== 100 && (
                                <button
                                  type="button"
                                  className="ltw-scale-reset"
                                  onClick={() => handleSettingsChange({ weatherScale: 1.0 })}
                                >
                                  Reset 100%
                                </button>
                              )}
                              <span className="ltw-scale-value">
                                {Math.round((settings.weatherScale ?? 1.0) * 100)}%
                              </span>
                            </div>
                          </div>
                          <input
                            type="range"
                            min="0.5"
                            max="3.0"
                            step="0.05"
                            value={settings.weatherScale ?? 1.0}
                            onChange={(e) => handleSettingsChange({ weatherScale: parseFloat(e.target.value) })}
                            className="range-input"
                            style={{ width: '100%' }}
                          />
                          <div className="ltw-scale-labels">
                            <span>50% (Compact)</span>
                            <span>100% (Default)</span>
                            <span>300% (Huge)</span>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 4. Layout & Appearance Card */}
                  <div className="ltw-subcard">
                    <div className="ltw-subcard-header">
                      <h4 className="ltw-subcard-title">📐 Layout &amp; Appearance</h4>
                    </div>

                    <div className="ltw-toggle-stack">
                      <div className="settings-toggle-row">
                        <div className="ltw-row-info">
                          <div className="ltw-row-title">🧩 Combine into Single Box</div>
                          <div className="ltw-row-desc">Merge Time/Date into the Location/Weather pill instead of two separate boxes.</div>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            checked={settings.combineDateTimeWithLocation ?? false}
                            onChange={(e) => handleSettingsChange({ combineDateTimeWithLocation: e.target.checked })}
                          />
                          <span className="slider"></span>
                        </label>
                      </div>

                      <div
                        className="settings-toggle-row"
                        style={{ opacity: (settings.combineDateTimeWithLocation ?? false) ? 0.55 : 1 }}
                      >
                        <div className="ltw-row-info">
                          <div className="ltw-row-title">🔄 Swap Left &amp; Right Boxes</div>
                          <div className="ltw-row-desc">
                            {(settings.combineDateTimeWithLocation ?? false)
                              ? 'Turn off "Combine into Single Box" above to position boxes left/right.'
                              : 'When on, Location/Weather sits on the Left and Time/Date sits on the Right.'}
                          </div>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            checked={settings.swapLocationTimePositions ?? false}
                            disabled={settings.combineDateTimeWithLocation ?? false}
                            onChange={(e) => handleSettingsChange({ swapLocationTimePositions: e.target.checked })}
                          />
                          <span className="slider"></span>
                        </label>
                      </div>

                      <div className="settings-toggle-row">
                        <div className="ltw-row-info">
                          <div className="ltw-row-title">🎨 Show Background Box</div>
                          <div className="ltw-row-desc">Show a dark frosted background behind location, time, and weather text.</div>
                        </div>
                        <label className="toggle-switch">
                          <input
                            type="checkbox"
                            checked={settings.showBackground ?? true}
                            onChange={(e) => handleSettingsChange({ showBackground: e.target.checked })}
                          />
                          <span className="slider"></span>
                        </label>
                      </div>
                    </div>

                    <div className="ltw-scale-box">
                      <div className="ltw-scale-header">
                        <div>
                          <div className="ltw-row-title">🔍 Overlay Size Scale</div>
                          <div className="ltw-row-desc">Resize the Location, Time &amp; Weather block on your stream.</div>
                        </div>
                        <div className="ltw-scale-actions">
                          {Math.round((settings.timeWeatherLocationScale || 1.0) * 100) !== 100 && (
                            <button
                              type="button"
                              className="ltw-scale-reset"
                              onClick={() => handleSettingsChange({ timeWeatherLocationScale: 1.0 })}
                            >
                              Reset 100%
                            </button>
                          )}
                          <span className="ltw-scale-value">
                            {Math.round((settings.timeWeatherLocationScale || 1.0) * 100)}%
                          </span>
                        </div>
                      </div>
                      <input
                        type="range"
                        min="0.3"
                        max="3.0"
                        step="0.1"
                        value={settings.timeWeatherLocationScale || 1.0}
                        onChange={(e) => handleSettingsChange({ timeWeatherLocationScale: parseFloat(e.target.value) })}
                        className="range-input"
                        style={{ width: '100%' }}
                      />
                      <div className="ltw-scale-labels">
                        <span>30% (Tiny)</span>
                        <span>100% (Normal)</span>
                        <span>300% (Huge)</span>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </CollapsibleSection>

          {/* Map Section */}
          <CollapsibleSection
            id="minimap"
            title="Map"
            icon="🗺️"
            hidden={!isSectionVisible('minimap')}
            isCollapsed={isSectionCollapsed('minimap')}
            onToggle={() => toggleSection('minimap')}
          >
            {/* Dedicated Full Screen Map Webpage Box for OBS */}
            <div style={{
              background: 'linear-gradient(135deg, rgba(14, 165, 233, 0.12), rgba(15, 23, 42, 0.6))',
              border: '1px solid rgba(56, 189, 248, 0.35)',
              borderRadius: '12px',
              padding: '16px',
              marginBottom: '20px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '1.2em' }}>🗺️</span>
                    <strong style={{ fontSize: '1.05em', color: '#38bdf8' }}>Full Screen Map (OBS Browser Source)</strong>
                    <span style={{ fontSize: '0.72em', background: '#38bdf8', color: '#000', fontWeight: 'bold', padding: '2px 6px', borderRadius: '4px' }}>NEW</span>
                  </div>
                  <div style={{ fontSize: '0.82em', color: 'var(--text-secondary)', marginTop: '4px' }}>
                    A dedicated realtime GPS map webpage you can paste directly as a Browser Source in OBS Studio.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  {/* Format Selector Dropdown */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#94a3b8' }}>Format:</label>
                    <select
                      value={settings.mapFormat || '1080p'}
                      onChange={(e) => {
                        const val = e.target.value as '1080p' | '1080x1920' | 'fill';
                        handleSettingsChange({ mapFormat: val });
                      }}
                      style={{
                        background: 'rgba(15, 23, 42, 0.95)',
                        color: '#38bdf8',
                        border: '1px solid rgba(56, 189, 248, 0.4)',
                        fontSize: '0.82em',
                        padding: '5px 8px',
                        borderRadius: '6px',
                        fontWeight: 'bold',
                        cursor: 'pointer'
                      }}
                    >
                      <option value="1080p">🖥️ 1080p Horizontal (1920x1080)</option>
                      <option value="720p">📺 720p Horizontal (1280x720)</option>
                      <option value="1080x1920">📱 1080x1920 Vertical (9:16)</option>
                      <option value="720x1280">📱 720x1280 Vertical (9:16)</option>
                      <option value="fill">📐 Auto-Fill Window (100%)</option>
                    </select>
                  </div>

                  <button
                    className="btn btn-secondary btn-small"
                    onClick={() => {
                      const fmt = settings.mapFormat || '1080p';
                      const url = `${window.location.origin}/map${fmt !== 'fill' ? `?res=${fmt}` : ''}`;
                      navigator.clipboard.writeText(url);
                      const labels: Record<string, string> = {
                        '1080p': '1080p Horizontal',
                        '720p': '720p Horizontal',
                        '1080x1920': '1080x1920 Vertical',
                        '720x1280': '720x1280 Vertical',
                        'fill': 'Full Window'
                      };
                      setToast({ type: 'saved', message: `📋 Full Map (${labels[fmt] || fmt}) link copied!` });
                      setTimeout(() => setToast(null), 3000);
                    }}
                    style={{ background: 'rgba(56, 189, 248, 0.2)', border: '1px solid rgba(56, 189, 248, 0.4)', color: '#38bdf8', fontWeight: 'bold' }}
                    title="Copy formatted /map URL to paste in OBS"
                  >
                    📋 Copy Map Link
                  </button>
                  <button
                    className="btn btn-primary btn-small"
                    onClick={() => {
                      const fmt = settings.mapFormat || '1080p';
                      const url = `/map${fmt !== 'fill' ? `?res=${fmt}` : ''}`;
                      window.open(url, '_blank');
                    }}
                    style={{ fontWeight: 'bold' }}
                    title="Open full map webpage in new tab"
                  >
                    🚀 Open Map
                  </button>
                </div>
              </div>

              {/* OBS Quick URL input & instructions */}
              <div style={{ marginTop: '12px', background: 'rgba(0, 0, 0, 0.35)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '0.8em', opacity: 0.7, whiteSpace: 'nowrap' }}>OBS Browser Source URL:</span>
                  <input
                    type="text"
                    readOnly
                    value={typeof window !== 'undefined' ? `${window.location.origin}/map${(settings.mapFormat || '1080p') !== 'fill' ? `?res=${settings.mapFormat || '1080p'}` : ''}` : `/map?res=${settings.mapFormat || '1080p'}`}
                    onClick={(e) => (e.target as HTMLInputElement).select()}
                    style={{
                      flex: 1,
                      background: 'rgba(255, 255, 255, 0.06)',
                      border: '1px solid rgba(255, 255, 255, 0.15)',
                      borderRadius: '6px',
                      color: '#38bdf8',
                      fontFamily: 'monospace',
                      fontSize: '0.85em',
                      padding: '5px 10px',
                      cursor: 'pointer'
                    }}
                  />
                  <button
                    className="btn btn-secondary btn-small"
                    onClick={() => {
                      const fmt = settings.mapFormat || '1080p';
                      const url = `${window.location.origin}/map${fmt !== 'fill' ? `?res=${fmt}` : ''}`;
                      navigator.clipboard.writeText(url);
                      const labels: Record<string, string> = {
                        '1080p': '1080p Horizontal',
                        '720p': '720p Horizontal',
                        '1080x1920': '1080x1920 Vertical',
                        '720x1280': '720x1280 Vertical',
                        'fill': 'Full Window'
                      };
                      setToast({ type: 'saved', message: `📋 Full Map (${labels[fmt] || fmt}) link copied!` });
                      setTimeout(() => setToast(null), 3000);
                    }}
                    style={{ padding: '5px 12px', fontSize: '0.8em' }}
                  >
                    Copy
                  </button>
                </div>
                <div style={{ fontSize: '0.78em', color: 'rgba(255, 255, 255, 0.6)', marginTop: '8px', display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
                  <span>
                    📐 <strong>OBS Resolution:</strong>{' '}
                    {settings.mapFormat === '1080x1920' ? (
                      <strong style={{ color: '#38bdf8' }}>Width: 1080, Height: 1920</strong>
                    ) : settings.mapFormat === '720x1280' ? (
                      <strong style={{ color: '#38bdf8' }}>Width: 720, Height: 1280</strong>
                    ) : settings.mapFormat === '720p' ? (
                      <strong style={{ color: '#38bdf8' }}>Width: 1280, Height: 720</strong>
                    ) : settings.mapFormat === '1080p' ? (
                      <strong style={{ color: '#38bdf8' }}>Width: 1920, Height: 1080</strong>
                    ) : (
                      <strong style={{ color: '#38bdf8' }}>Match your OBS canvas (e.g. 1920x1080, 1280x720, 1080x1920, or 720x1280)</strong>
                    )}
                  </span>
                  <span>⚡ <strong>FPS:</strong> 30 or 60</span>
                  <span>💡 <strong>Realtime:</strong> Settings configured below update your OBS map automatically!</span>
                </div>
              </div>

              {/* Map UI Elements Customization Panel */}
              <div style={{ marginTop: '14px', background: 'rgba(15, 23, 42, 0.6)', border: '1px solid rgba(56, 189, 248, 0.2)', borderRadius: '10px', padding: '12px 14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px', flexWrap: 'wrap', gap: '6px' }}>
                  <span style={{ fontSize: '0.88em', fontWeight: 'bold', color: '#38bdf8' }}>
                    🎛️ Map UI & Telemetry Elements
                  </span>
                  <span style={{ fontSize: '0.75em', color: 'rgba(255, 255, 255, 0.5)' }}>
                    Check elements to display on your OBS map
                  </span>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '8px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowHud ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowHud: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>🎛️ Master HUD Overlay</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowSpeed ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowSpeed: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>⚡ Speedometer</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowTime ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowTime: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>🕐 Local Clock</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowAltitude ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowAltitude: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>⛰️ Altitude / Height</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowCoords ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowCoords: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>📍 GPS Coordinates</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowLocation ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowLocation: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>🗺️ Location Name</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowHeading ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowHeading: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>🧭 Compass / Heading</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowStatus ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowStatus: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>🟢 GPS Live Badge</span>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', background: 'rgba(255,255,255,0.03)', padding: '6px 10px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <input
                      type="checkbox"
                      checked={settings.mapShowTrail ?? true}
                      onChange={(e) => handleSettingsChange({ mapShowTrail: e.target.checked })}
                    />
                    <span style={{ fontSize: '0.82em', fontWeight: '600' }}>✨ Breadcrumb Trail</span>
                  </label>
                </div>
              </div>

              {/* Map Zoom Level Control */}
              <div style={{ marginTop: '12px', background: 'rgba(15, 23, 42, 0.6)', border: '1px solid rgba(56, 189, 248, 0.2)', borderRadius: '10px', padding: '12px 14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '0.88em', fontWeight: 'bold', color: '#38bdf8' }}>
                      🔍 Map Zoom Level
                    </span>
                    <span style={{ fontSize: '0.9em', fontWeight: 'bold', color: '#60a5fa', background: 'rgba(96, 165, 250, 0.15)', padding: '2px 8px', borderRadius: '6px', border: '1px solid rgba(96, 165, 250, 0.3)' }}>
                      {(settings.mapZoom ?? 15).toFixed(1)}x
                    </span>
                  </div>

                  {/* Preset quick buttons */}
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {[
                      { label: '🏙️ Street (17x)', value: 17 },
                      { label: '📍 Normal (15x)', value: 15 },
                      { label: '🌆 City (13x)', value: 13 },
                      { label: '🗺️ Region (10x)', value: 10 },
                      { label: '🌍 World (5x)', value: 5 }
                    ].map(preset => (
                      <button
                        key={preset.value}
                        type="button"
                        onClick={() => handleSettingsChange({ mapZoom: preset.value })}
                        style={{
                          background: (settings.mapZoom ?? 15) === preset.value ? 'rgba(56, 189, 248, 0.35)' : 'rgba(255, 255, 255, 0.05)',
                          border: `1px solid ${(settings.mapZoom ?? 15) === preset.value ? '#38bdf8' : 'rgba(255, 255, 255, 0.12)'}`,
                          color: (settings.mapZoom ?? 15) === preset.value ? '#38bdf8' : '#cbd5e1',
                          padding: '3px 8px',
                          borderRadius: '6px',
                          fontSize: '0.75em',
                          fontWeight: 'bold',
                          cursor: 'pointer'
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => handleSettingsChange({ mapZoom: Math.max(1, (settings.mapZoom ?? 15) - 1) })}
                    style={{ padding: '4px 10px', fontSize: '0.85em', fontWeight: 'bold' }}
                    title="Zoom Out"
                  >
                    ➖ Zoom Out
                  </button>
                  <input
                    type="range"
                    min="1"
                    max="20"
                    step="0.5"
                    value={settings.mapZoom ?? 15}
                    onChange={(e) => handleSettingsChange({ mapZoom: parseFloat(e.target.value) })}
                    className="slider"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => handleSettingsChange({ mapZoom: Math.min(20, (settings.mapZoom ?? 15) + 1) })}
                    style={{ padding: '4px 10px', fontSize: '0.85em', fontWeight: 'bold' }}
                    title="Zoom In"
                  >
                    ➕ Zoom In
                  </button>
                </div>
              </div>

              {/* Map UI & HUD Scale Control */}
              <div style={{ marginTop: '12px', background: 'rgba(15, 23, 42, 0.6)', border: '1px solid rgba(56, 189, 248, 0.2)', borderRadius: '10px', padding: '12px 14px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '0.88em', fontWeight: 'bold', color: '#38bdf8' }}>
                      📐 Map UI & HUD Scale
                    </span>
                    <span style={{ fontSize: '0.9em', fontWeight: 'bold', color: '#60a5fa', background: 'rgba(96, 165, 250, 0.15)', padding: '2px 8px', borderRadius: '6px', border: '1px solid rgba(96, 165, 250, 0.3)' }}>
                      {Math.round((settings.mapUiScale ?? 1.0) * 100)}%
                    </span>
                  </div>

                  {/* Preset quick buttons */}
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {[
                      { label: 'Compact (75%)', value: 0.75 },
                      { label: 'Normal (100%)', value: 1.0 },
                      { label: 'Large (125%)', value: 1.25 },
                      { label: 'Extra Large (150%)', value: 1.5 }
                    ].map(preset => (
                      <button
                        key={preset.value}
                        type="button"
                        onClick={() => handleSettingsChange({ mapUiScale: preset.value })}
                        style={{
                          background: (settings.mapUiScale ?? 1.0) === preset.value ? 'rgba(56, 189, 248, 0.35)' : 'rgba(255, 255, 255, 0.05)',
                          border: `1px solid ${(settings.mapUiScale ?? 1.0) === preset.value ? '#38bdf8' : 'rgba(255, 255, 255, 0.12)'}`,
                          color: (settings.mapUiScale ?? 1.0) === preset.value ? '#38bdf8' : '#cbd5e1',
                          padding: '3px 8px',
                          borderRadius: '6px',
                          fontSize: '0.75em',
                          fontWeight: 'bold',
                          cursor: 'pointer'
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => handleSettingsChange({ mapUiScale: Math.max(0.5, Math.round(((settings.mapUiScale ?? 1.0) - 0.1) * 100) / 100) })}
                    style={{ padding: '4px 10px', fontSize: '0.85em', fontWeight: 'bold' }}
                    title="Scale Down"
                  >
                    ➖ Scale Down
                  </button>
                  <input
                    type="range"
                    min="0.5"
                    max="2.0"
                    step="0.05"
                    value={settings.mapUiScale ?? 1.0}
                    onChange={(e) => handleSettingsChange({ mapUiScale: parseFloat(e.target.value) })}
                    className="slider"
                    style={{ flex: 1 }}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => handleSettingsChange({ mapUiScale: Math.min(2.0, Math.round(((settings.mapUiScale ?? 1.0) + 0.1) * 100) / 100) })}
                    style={{ padding: '4px 10px', fontSize: '0.85em', fontWeight: 'bold' }}
                    title="Scale Up"
                  >
                    ➕ Scale Up
                  </button>
                </div>
              </div>
            </div>

            <div className="setting-group">
              <label className="group-label">Minimap Display Mode (on Main Overlay)</label>
              <RadioGroup
                value={settings.showMinimap ? 'always' : settings.minimapSpeedBased ? 'speed' : 'hidden'}
                onChange={(value) => {
                  if (value === 'always') {
                    handleSettingsChange({ showMinimap: true, minimapSpeedBased: false });
                  } else if (value === 'speed') {
                    handleSettingsChange({ showMinimap: false, minimapSpeedBased: true });
                  } else {
                    handleSettingsChange({ showMinimap: false, minimapSpeedBased: false });
                  }
                }}
                options={[
                  { value: 'always', label: 'Always Show', icon: '👁️' },
                  { value: 'speed', label: 'Auto on Movement', icon: '🏃' },
                  { value: 'hidden', label: 'Hidden', icon: '🚫' }
                ]}
              />

            </div>

            {(settings.showMinimap || settings.minimapSpeedBased) && (
              <>
                <div className="setting-group">
                  <label className="group-label">Map Style</label>
                  <RadioGroup
                    value={settings.mapStyle || 'auto'}
                    onChange={(value) => handleSettingsChange({ mapStyle: value as any })}
                    options={[
                      { value: 'auto', label: 'Auto (Day/Night)', icon: '🌓' },
                      { value: 'gta5', label: 'GTA 5 Map', icon: '🎮' },
                      { value: 'dark', label: 'Dark Vector', icon: '🌙' }
                    ]}
                  />
                </div>

                <div className="setting-group">
                  <label className="group-label">Map Shape</label>
                  <RadioGroup
                    value={settings.minimapShape || 'circle'}
                    onChange={(value) => handleSettingsChange({ minimapShape: value as 'circle' | 'square' })}
                    options={[
                      { value: 'circle', label: 'Circle Map', icon: '⭕', description: 'Classic circular radar style' },
                      { value: 'square', label: 'Square Map', icon: '🔳', description: 'Modern squared card style' }
                    ]}
                  />
                </div>

                <div className="setting-group">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <label className="group-label" style={{ marginBottom: 0 }}>Map Size</label>
                    <span style={{ fontSize: '0.9em', fontWeight: 'bold', color: 'var(--accent-color)' }}>
                      {settings.minimapScale || 100}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min="50"
                    max="200"
                    step="10"
                    value={settings.minimapScale || 100}
                    onChange={(e) => handleSettingsChange({ minimapScale: parseInt(e.target.value) })}
                    className="range-input"
                    style={{ width: '100%' }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8em', opacity: 0.6, marginTop: '4px' }}>
                    <span>Small</span>
                    <span>Normal</span>
                    <span>Large</span>
                  </div>
                </div>

                <div className="setting-group">
                  <label className="group-label">Map Position ({settings.minimapX || 0}, {settings.minimapY || 0})</label>

                  {/* Side Toggle Buttons */}
                  <div style={{ marginBottom: '12px' }}>
                    <RadioGroup
                      value={settings.minimapPosition || 'left'}
                      onChange={(value) => handleSettingsChange({ minimapPosition: value as 'left' | 'right' })}
                      options={[
                        { value: 'left', label: 'Stick Left Edge', icon: '⬅️' },
                        { value: 'right', label: 'Stick Right Edge', icon: '➡️' }
                      ]}
                    />
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>

                    {/* Up Button */}
                    <button
                      className="btn btn-secondary btn-small"
                      style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                      onClick={() => handleSettingsChange({ minimapY: (settings.minimapY || 0) + 10 })}
                    >
                      ▲
                    </button>

                    <div style={{ display: 'flex', gap: '8px' }}>
                      {/* Left Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ minimapX: (settings.minimapX || 0) - 10 })}
                      >
                        ◀
                      </button>

                      {/* Reset Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 8px', fontSize: '0.8em', fontWeight: 'bold' }}
                        onClick={() => handleSettingsChange({ minimapX: 0, minimapY: 0 })}
                      >
                        Reset
                      </button>

                      {/* Right Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ minimapX: (settings.minimapX || 0) + 10 })}
                      >
                        ▶
                      </button>
                    </div>

                    {/* Down Button */}
                    <button
                      className="btn btn-secondary btn-small"
                      style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                      onClick={() => handleSettingsChange({ minimapY: (settings.minimapY || 0) - 10 })}
                    >
                      ▼
                    </button>
                  </div>
                </div>
              </>
            )}

            <div className="setting-group">
              <label className="group-label">Zoom Level Presets</label>
              <RadioGroup
                value={settings.mapZoomLevel}
                onChange={(value) => {
                  const presetZoomMap: Record<string, number> = {
                    neighbourhood: 15,
                    city: 13,
                    state: 8,
                    country: 5,
                    ocean: 3,
                    continental: 1,
                  };
                  const zoomNum = presetZoomMap[value] || 15;
                  handleSettingsChange({ mapZoomLevel: value as MapZoomLevel, customMapZoom: zoomNum });
                }}
                options={[
                  { value: 'neighbourhood', label: 'Neighbourhood (15x)', icon: '🏘️' },
                  { value: 'city', label: 'City (13x)', icon: '🏙️' },
                  { value: 'state', label: 'State (8x)', icon: '🗺️' },
                  { value: 'country', label: 'Country (5x)', icon: '🌍' },
                  { value: 'ocean', label: 'Ocean (3x)', icon: '🌊' },
                  { value: 'continental', label: 'Continental (1x)', icon: '🌎' }
                ]}
              />
            </div>

            <div className="setting-group" style={{ marginTop: '16px', background: 'rgba(255,255,255,0.03)', padding: '16px', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.08)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <label className="group-label" style={{ margin: 0, fontSize: '0.95rem' }}>🔍 Custom Zoom Scale</label>
                <span style={{ fontSize: '1.1rem', fontWeight: 'bold', color: '#38bdf8', fontFamily: 'monospace', background: 'rgba(56,189,248,0.1)', padding: '2px 8px', borderRadius: '6px' }}>
                  {(settings.customMapZoom ?? 15).toFixed(1)}x
                </span>
              </div>
              <input
                type="range"
                min="1"
                max="20"
                step="0.25"
                value={settings.customMapZoom ?? 15}
                onChange={(e) => handleSettingsChange({ customMapZoom: parseFloat(e.target.value) })}
                style={{ width: '100%', accentColor: '#38bdf8', height: '6px', cursor: 'pointer' }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75em', color: '#94a3b8', marginTop: '6px' }}>
                <span>1x (Continental)</span>
                <span>10x (State/City)</span>
                <span>20x (Max Zoom)</span>
              </div>
            </div>
          </CollapsibleSection>

          {/* Altitude & Speed Section */}
          <CollapsibleSection
            id="altitudespeed"
            title="Altitude & Speed"
            icon="📊"
            hidden={!isSectionVisible('altitudespeed')}
            isCollapsed={isSectionCollapsed('altitudespeed')}
            onToggle={() => toggleSection('altitudespeed')}
          >
            <div className="setting-group">
              <label className="group-label">Altitude Display</label>
              <RadioGroup
                value={settings.altitudeDisplay || 'auto'}
                onChange={(value) => handleSettingsChange({ altitudeDisplay: value as DisplayMode })}
                options={[
                  { value: 'always', label: 'Always Show', icon: '👁️' },
                  { value: 'auto', label: 'Auto', icon: '📈', description: 'Shows when elevation >500m (mountains/hills)' },
                  { value: 'hidden', label: 'Hidden', icon: '🚫' }
                ]}
              />
            </div>

            <div className="setting-group">
              <label className="group-label">Speed Display</label>
              <RadioGroup
                value={settings.speedDisplay || 'auto'}
                onChange={(value) => handleSettingsChange({ speedDisplay: value as DisplayMode })}
                options={[
                  { value: 'always', label: 'Always Show', icon: '👁️' },
                  { value: 'auto', label: 'Auto', icon: '🏃', description: 'Shows when ≥10 km/h. Hides when GPS stale (>10s)' },
                  { value: 'hidden', label: 'Hidden', icon: '🚫' }
                ]}
              />
            </div>
          </CollapsibleSection>

          {/* Calorie Tracker Section */}
          <CollapsibleSection
            id="calories"
            title="Calorie Tracker"
            icon="🔥"
            hidden={!isSectionVisible('calories')}
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showCalorieTracker ?? false}
                  onChange={(e) => handleSettingsChange({ showCalorieTracker: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Show on overlay</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('calories')}
            onToggle={() => toggleSection('calories')}
          >
            <div className="setting-group">
              <div className="checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={settings.showCalorieTracker ?? false}
                    onChange={(e) => handleSettingsChange({ showCalorieTracker: e.target.checked })}
                    className="checkbox-input"
                  />
                  <span className="checkbox-text">Show Calorie Burner Overlay</span>
                </label>
                <p className="setting-description" style={{ marginLeft: '28px', fontSize: '0.85em', opacity: 0.7 }}>
                  Displays a red progress bar based on calories burned from walking distance.
                </p>
              </div>
            </div>

            {settings.showCalorieTracker && (
              <>
                <div className="setting-group">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <label className="group-label" style={{ marginBottom: 0 }}>Daily Calorie Goal</label>
                    <span style={{ fontSize: '0.9em', fontWeight: 'bold', color: 'var(--accent-color)' }}>
                      {settings.calorieGoal || 500} kcal
                    </span>
                  </div>
                  <input
                    type="range"
                    min="100"
                    max="2000"
                    step="50"
                    value={settings.calorieGoal || 500}
                    onChange={(e) => handleSettingsChange({ calorieGoal: parseInt(e.target.value) })}
                    className="range-input"
                    style={{ width: '100%' }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8em', opacity: 0.6, marginTop: '4px' }}>
                    <span>100 kcal</span>
                    <span>500 kcal</span>
                    <span>2000 kcal</span>
                  </div>
                </div>

                {/* Scale and Position Controls */}
                <div className="setting-group">
                  <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                    {/* Scale Control */}
                    <div style={{ flex: 1, minWidth: '150px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Scale</label>
                        <span style={{ fontSize: '0.85em' }}>{Math.round((settings.calorieTrackerScale || 1) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0.5"
                        max="2.0"
                        step="0.1"
                        value={settings.calorieTrackerScale || 1}
                        onChange={(e) => handleSettingsChange({ calorieTrackerScale: parseFloat(e.target.value) })}
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Position Controls (D-Pad) */}
                    <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>Position ({settings.calorieTrackerX || 0}, {settings.calorieTrackerY || 0})</label>

                      {/* Up Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ calorieTrackerY: (settings.calorieTrackerY || 0) + 10 })}
                      >
                        ▲
                      </button>

                      {/* Left, Reset, Right */}
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ calorieTrackerX: (settings.calorieTrackerX || 0) - 10 })}
                        >
                          ◀
                        </button>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ calorieTrackerX: 0, calorieTrackerY: 0, calorieTrackerScale: 1 })}
                        >
                          Reset
                        </button>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ calorieTrackerX: (settings.calorieTrackerX || 0) + 10 })}
                        >
                          ▶
                        </button>
                      </div>

                      {/* Down Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ calorieTrackerY: (settings.calorieTrackerY || 0) - 10 })}
                      >
                        ▼
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </CollapsibleSection>

          {/* Distance Goal Progress Bar Section */}
          <CollapsibleSection
            id="distance"
            title="Distance Goal Progress Bar"
            icon="🛼"
            hidden={!isSectionVisible('distance')}
            badge={
              <span className="badge" style={{ background: 'rgba(0, 255, 102, 0.15)', color: '#00ff66', border: '1px solid rgba(0, 255, 102, 0.3)', padding: '2px 8px', borderRadius: '4px', fontSize: '0.8em', fontWeight: 'bold' }}>
                Walk / Skate / Run
              </span>
            }
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showDistanceTracker ?? false}
                  onChange={(e) => handleSettingsChange({ showDistanceTracker: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Show on overlay</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('distance')}
            onToggle={() => toggleSection('distance')}
          >

            <div className="setting-group" style={{ marginBottom: settings.showDistanceTracker ? '14px' : 0 }}>
              <p className="setting-description" style={{ fontSize: '0.86em', opacity: 0.72, margin: 0 }}>
                Displays an animated glassmorphic progress bar overlay as you walk, skate, or travel to your destination.
                {!settings.showDistanceTracker && ' Toggle "Show on overlay" above to enable and configure it.'}
              </p>
            </div>

            {settings.showDistanceTracker && (
              <>
                {/* Live Preview Box */}
                {(() => {
                  const previewSettings = localTestFillProgress !== null
                    ? { ...settings, isTestingFill: true, testFillProgress: localTestFillProgress }
                    : settings;
                  const { current: previewCurrent, goal: previewGoal, pct, remaining, unit } = calculateDistanceProgress({
                    settings: previewSettings,
                  });
                  const isDest = settings.distanceMode === 'destination';
                  const missingStartInDest = isDest && (settings.startLat == null || settings.startLon == null);

                  return (
                    <div style={{ marginBottom: '20px', padding: '16px', background: 'rgba(0, 0, 0, 0.4)', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)' }}>
                      <div style={{ fontSize: '0.85em', fontWeight: 'bold', color: 'rgba(255, 255, 255, 0.6)', marginBottom: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                          <span>LIVE OVERLAY PREVIEW</span>
                          <button
                            className="btn btn-primary btn-small"
                            disabled={isTestingFillAnimation}
                            onClick={runTestFillAnimation}
                            style={{ padding: '3px 10px', fontSize: '0.8em', background: '#00ff66', color: '#000', fontWeight: 'bold', cursor: 'pointer' }}
                          >
                            {isTestingFillAnimation ? '⏳ Filling Preview...' : '🎬 Test Fill Animation'}
                          </button>
                          {missingStartInDest && (
                            <span style={{ fontSize: '0.78em', color: '#38bdf8', fontWeight: 500 }}>
                              Waiting for Start Coords (auto-captures on first GPS update)
                            </span>
                          )}
                        </div>
                        <span>{pct.toFixed(1)}% ({remaining.toFixed(1)} {unit} left)</span>
                      </div>
                      <div style={{ padding: '10px 0', overflowX: 'auto', display: 'flex', justifyContent: 'center' }}>
                        <DistanceTracker
                          current={previewCurrent}
                          goal={previewGoal}
                          unit={unit}
                          title={settings.distanceTitle || ''}
                          locationText={settings.destinationName ? (settings.destinationName.toUpperCase().startsWith('TO:') ? settings.destinationName.toUpperCase() : `TO: ${settings.destinationName.toUpperCase()}`) : ''}
                          currentLocationText={(settings.distanceShowCurrentLocation ?? true) ? 'IN: CURRENT LOCATION' : ''}
                          icon={settings.distanceIcon || '🛼'}
                          visible={true}
                          color={settings.distanceColor || 'neon-green'}
                          styleVariant={settings.distanceStyle || 'default'}
                          fontStyle={settings.distanceFont || 'default'}
                          scale={1}
                          x={0}
                          y={0}
                          isDemo={true}
                          showRemaining={settings.distanceShowRemaining ?? true}
                          isDestinationMode={isDest}
                        />
                      </div>
                    </div>
                  );
                })()}

                {/* Mode Selector: Manual vs GPS Destination */}
                <div className="setting-group" style={{ background: 'rgba(255, 255, 255, 0.04)', padding: '16px', borderRadius: '10px', marginBottom: '16px' }}>
                  <label className="group-label" style={{ marginBottom: '10px', color: '#00ff66', fontWeight: 'bold' }}>📍 Tracking Mode</label>
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                    <button
                      className={`btn ${settings.distanceMode !== 'destination' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => handleSettingsChange({ distanceMode: 'manual' })}
                      style={{ flex: 1, minWidth: '160px', padding: '10px', fontWeight: 'bold' }}
                    >
                      📊 Manual / Step Counter
                    </button>
                    <button
                      className={`btn ${settings.distanceMode === 'destination' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => handleSettingsChange({ distanceMode: 'destination' })}
                      style={{ flex: 1, minWidth: '160px', padding: '10px', fontWeight: 'bold' }}
                    >
                      🎯 Realtime GPS Destination
                    </button>
                  </div>
                </div>

                {/* GPS Destination Target Controls */}
                {settings.distanceMode === 'destination' ? (
                  <div className="setting-group" style={{ background: 'rgba(0, 255, 102, 0.05)', border: '1px solid rgba(0, 255, 102, 0.2)', padding: '16px', borderRadius: '10px', marginBottom: '16px' }}>
                    <label className="group-label" style={{ marginBottom: '12px', color: '#00ff66', fontWeight: 'bold', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>🎯 Destination GPS Coords & Trip Setup</span>
                      <span style={{ fontSize: '0.85em', opacity: 0.8, color: '#ffffff' }}>Auto-calculates progress from GPS</span>
                    </label>

                    {/* Destination Name & Place Search */}
                    <div style={{ marginBottom: '14px' }}>
                      <label style={{ display: 'block', fontSize: '0.85em', opacity: 0.8, marginBottom: '6px' }}>Destination Name / Label</label>
                      <input
                        type="text"
                        placeholder="e.g. Central Park, NY"
                        value={settings.destinationName || ''}
                        onChange={(e) => handleSettingsChange({ destinationName: e.target.value })}
                        className="text-input"
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Place Search Lookup */}
                    <div style={{ marginBottom: '14px', background: 'rgba(0, 210, 255, 0.06)', padding: '10px 12px', borderRadius: '8px', border: '1px solid rgba(0, 210, 255, 0.25)' }}>
                      <label style={{ display: 'block', fontSize: '0.85em', color: '#38bdf8', fontWeight: 'bold', marginBottom: '6px' }}>
                        🔍 Search Place / Landmark (Auto-fills Destination Name &amp; Coords)
                      </label>
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <input
                          type="text"
                          placeholder="Type e.g. Times Square, NYC or Golden Gate Bridge..."
                          value={destSearchQuery}
                          onChange={(e) => {
                            setDestSearchQuery(e.target.value);
                            if (destSearchError) setDestSearchError('');
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleSearchDestination();
                            }
                          }}
                          className="text-input"
                          style={{ flex: '1 1 200px', fontSize: '0.9em' }}
                        />
                        <button
                          type="button"
                          onClick={handleSearchDestination}
                          disabled={isSearchingDest || !destSearchQuery.trim()}
                          className="btn btn-primary btn-small"
                          style={{ padding: '6px 14px', fontWeight: 'bold' }}
                        >
                          {isSearchingDest ? 'Searching...' : 'Search'}
                        </button>
                      </div>
                      {destSearchError && (
                        <div style={{ fontSize: '0.78em', color: '#f87171', marginTop: '6px' }}>{destSearchError}</div>
                      )}
                      {destSearchResults.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '8px' }}>
                          {destSearchResults.map((item, idx) => (
                            <button
                              key={`${item.lat}_${item.lon}_${idx}`}
                              type="button"
                              onClick={() => {
                                handleSettingsChange({
                                  destinationName: item.shortName,
                                  destinationLat: parseFloat(item.lat.toFixed(6)),
                                  destinationLon: parseFloat(item.lon.toFixed(6)),
                                });
                                setDestSearchResults([]);
                                setDestSearchQuery('');
                              }}
                              style={{
                                textAlign: 'left',
                                padding: '6px 10px',
                                borderRadius: '6px',
                                border: '1px solid rgba(255,255,255,0.12)',
                                background: 'rgba(0,0,0,0.45)',
                                color: '#e5e7eb',
                                fontSize: '0.82em',
                                cursor: 'pointer',
                                display: 'flex',
                                justifyContent: 'space-between',
                                gap: '8px',
                              }}
                            >
                              <span>📍 {item.displayName}</span>
                              <span style={{ opacity: 0.65, whiteSpace: 'nowrap' }}>
                                {item.lat.toFixed(4)}, {item.lon.toFixed(4)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Quick Paste Coords from Google Maps */}
                    <div style={{ marginBottom: '14px', background: 'rgba(0, 255, 102, 0.08)', padding: '10px 12px', borderRadius: '8px', border: '1px dashed rgba(0, 255, 102, 0.3)' }}>
                      <label style={{ display: 'block', fontSize: '0.85em', color: '#00ff66', fontWeight: 'bold', marginBottom: '4px' }}>
                        📋 Quick Paste Google Maps Coords (Decimal or DMS)
                      </label>
                      <input
                        type="text"
                        placeholder="Paste e.g. (40.755601, -73.985850) or 40°45'27.8&quot;N 73°49'30.8&quot;W"
                        onChange={(e) => {
                          const parsed = parseCoordinateString(e.target.value);
                          if (parsed) {
                            handleSettingsChange({
                              destinationLat: parsed.lat,
                              destinationLon: parsed.lon,
                            });
                          }
                        }}
                        onPaste={(e) => {
                          const text = e.clipboardData.getData('text');
                          const parsed = parseCoordinateString(text);
                          if (parsed) {
                            e.preventDefault();
                            handleSettingsChange({
                              destinationLat: parsed.lat,
                              destinationLon: parsed.lon,
                            });
                          }
                        }}
                        className="text-input"
                        style={{ width: '100%', fontSize: '0.9em' }}
                      />
                      <span style={{ fontSize: '0.75em', opacity: 0.7, marginTop: '4px', display: 'block' }}>
                        Paste any Google Maps format e.g. (40.755601, -73.985850) to auto-fill Destination Latitude & Longitude immediately!
                      </span>
                    </div>

                    {/* Coordinates Inputs: Destination Lat/Lon & Start Lat/Lon */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px', marginBottom: '14px' }}>
                      {/* Destination Coords */}
                      <div style={{ background: 'rgba(0,0,0,0.3)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.08)' }}>
                        <label style={{ display: 'block', fontSize: '0.85em', color: '#00ff66', fontWeight: 'bold', marginBottom: '8px' }}>🏁 Destination Coords</label>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <div>
                            <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Latitude</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={destLatInput}
                              onFocus={() => { activeCoordFieldRef.current = 'destLat'; }}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setDestLatInput(raw);
                                const parsed = parseFloat(raw);
                                if (raw.trim() !== '' && raw !== '-' && !raw.endsWith('.') && Number.isFinite(parsed) && parsed >= -90 && parsed <= 90) {
                                  handleSettingsChange({ destinationLat: parsed });
                                }
                              }}
                              onBlur={() => {
                                activeCoordFieldRef.current = null;
                                const parsed = parseFloat(destLatInput);
                                if (Number.isFinite(parsed) && parsed >= -90 && parsed <= 90) {
                                  handleSettingsChange({ destinationLat: parsed });
                                  setDestLatInput(String(parsed));
                                } else {
                                  setDestLatInput(settings.destinationLat !== undefined ? String(settings.destinationLat) : '25.7617');
                                }
                              }}
                              onPaste={(e) => {
                                const text = e.clipboardData.getData('text');
                                const parsed = parseCoordinateString(text);
                                if (parsed) {
                                  e.preventDefault();
                                  activeCoordFieldRef.current = null;
                                  setDestLatInput(String(parsed.lat));
                                  setDestLonInput(String(parsed.lon));
                                  handleSettingsChange({
                                    destinationLat: parsed.lat,
                                    destinationLon: parsed.lon,
                                  });
                                }
                              }}
                              className="text-input"
                              style={{ width: '100%', fontSize: '0.9em' }}
                            />
                          </div>
                          <div>
                            <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Longitude</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={destLonInput}
                              onFocus={() => { activeCoordFieldRef.current = 'destLon'; }}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setDestLonInput(raw);
                                const parsed = parseFloat(raw);
                                if (raw.trim() !== '' && raw !== '-' && !raw.endsWith('.') && Number.isFinite(parsed) && parsed >= -180 && parsed <= 180) {
                                  handleSettingsChange({ destinationLon: parsed });
                                }
                              }}
                              onBlur={() => {
                                activeCoordFieldRef.current = null;
                                const parsed = parseFloat(destLonInput);
                                if (Number.isFinite(parsed) && parsed >= -180 && parsed <= 180) {
                                  handleSettingsChange({ destinationLon: parsed });
                                  setDestLonInput(String(parsed));
                                } else {
                                  setDestLonInput(settings.destinationLon !== undefined ? String(settings.destinationLon) : '-80.1918');
                                }
                              }}
                              onPaste={(e) => {
                                const text = e.clipboardData.getData('text');
                                const parsed = parseCoordinateString(text);
                                if (parsed) {
                                  e.preventDefault();
                                  activeCoordFieldRef.current = null;
                                  setDestLatInput(String(parsed.lat));
                                  setDestLonInput(String(parsed.lon));
                                  handleSettingsChange({
                                    destinationLat: parsed.lat,
                                    destinationLon: parsed.lon,
                                  });
                                }
                              }}
                              className="text-input"
                              style={{ width: '100%', fontSize: '0.9em' }}
                            />
                          </div>
                        </div>
                      </div>

                      {/* Start Coords */}
                      <div style={{ background: 'rgba(0,0,0,0.3)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.08)' }}>
                        <label style={{ display: 'block', fontSize: '0.85em', color: '#00d2ff', fontWeight: 'bold', marginBottom: '8px' }}>🚀 Journey Start Coords (Auto-set on start)</label>
                        <div style={{ display: 'flex', gap: '8px' }}>
                          <div>
                            <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Latitude</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              placeholder="Auto-captured"
                              value={startLatInput}
                              onFocus={() => { activeCoordFieldRef.current = 'startLat'; }}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setStartLatInput(raw);
                                if (raw.trim() === '') {
                                  handleSettingsChange({ startLat: null });
                                  return;
                                }
                                const parsed = parseFloat(raw);
                                if (raw !== '-' && !raw.endsWith('.') && Number.isFinite(parsed) && parsed >= -90 && parsed <= 90) {
                                  handleSettingsChange({ startLat: parsed });
                                }
                              }}
                              onBlur={() => {
                                activeCoordFieldRef.current = null;
                                if (startLatInput.trim() === '') {
                                  handleSettingsChange({ startLat: null });
                                } else {
                                  const parsed = parseFloat(startLatInput);
                                  if (Number.isFinite(parsed) && parsed >= -90 && parsed <= 90) {
                                    handleSettingsChange({ startLat: parsed });
                                    setStartLatInput(String(parsed));
                                  } else {
                                    setStartLatInput(settings.startLat != null ? String(settings.startLat) : '');
                                  }
                                }
                              }}
                              className="text-input"
                              style={{ width: '100%', fontSize: '0.9em' }}
                            />
                          </div>
                          <div>
                            <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Longitude</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              placeholder="Auto-captured"
                              value={startLonInput}
                              onFocus={() => { activeCoordFieldRef.current = 'startLon'; }}
                              onChange={(e) => {
                                const raw = e.target.value;
                                setStartLonInput(raw);
                                if (raw.trim() === '') {
                                  handleSettingsChange({ startLon: null });
                                  return;
                                }
                                const parsed = parseFloat(raw);
                                if (raw !== '-' && !raw.endsWith('.') && Number.isFinite(parsed) && parsed >= -180 && parsed <= 180) {
                                  handleSettingsChange({ startLon: parsed });
                                }
                              }}
                              onBlur={() => {
                                activeCoordFieldRef.current = null;
                                if (startLonInput.trim() === '') {
                                  handleSettingsChange({ startLon: null });
                                } else {
                                  const parsed = parseFloat(startLonInput);
                                  if (Number.isFinite(parsed) && parsed >= -180 && parsed <= 180) {
                                    handleSettingsChange({ startLon: parsed });
                                    setStartLonInput(String(parsed));
                                  } else {
                                    setStartLonInput(settings.startLon != null ? String(settings.startLon) : '');
                                  }
                                }
                              }}
                              className="text-input"
                              style={{ width: '100%', fontSize: '0.9em' }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Unit Selector */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                      <div>
                        <label style={{ fontSize: '0.85em', opacity: 0.8, marginRight: '8px' }}>Distance Unit:</label>
                        <select
                          value={settings.distanceUnit || 'mi'}
                          onChange={(e) => handleSettingsChange({ distanceUnit: e.target.value as 'mi' | 'km' | 'm' })}
                          className="text-input"
                          style={{ padding: '4px 10px' }}
                        >
                          <option value="mi">Miles (mi)</option>
                          <option value="km">Kilometers (km)</option>
                          <option value="m">Meters (m)</option>
                        </select>
                      </div>

                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <button
                          className="btn btn-primary btn-small"
                          onClick={() => {
                            handleSettingsChange({
                              startLat: null,
                              startLon: null,
                              distanceCurrent: 0,
                              distanceResetTimestamp: Date.now(),
                            });
                            setToast({ type: 'saved', message: '🚀 Journey reset! Next GPS signal will auto-set your new start location.' });
                          }}
                          style={{ padding: '6px 12px', fontSize: '0.85em', background: '#00d2ff', color: '#000', fontWeight: 'bold' }}
                        >
                          🚀 Reset & Start New Journey
                        </button>

                        <button
                          className="btn btn-secondary btn-small"
                          onClick={() => {
                            if (navigator.geolocation) {
                              navigator.geolocation.getCurrentPosition(
                                (pos) => {
                                  handleSettingsChange({
                                    startLat: parseFloat(pos.coords.latitude.toFixed(5)),
                                    startLon: parseFloat(pos.coords.longitude.toFixed(5)),
                                  });
                                },
                                (err) => console.warn(err)
                              );
                            }
                          }}
                          style={{ padding: '6px 12px', fontSize: '0.85em' }}
                        >
                          📍 Set Browser GPS as Start
                        </button>
                      </div>
                    </div>

                    {/* Auto-set start location toggle */}
                    <div style={{ marginTop: '12px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={settings.autoSetStartOnGps ?? true}
                          onChange={(e) => handleSettingsChange({ autoSetStartOnGps: e.target.checked })}
                          className="checkbox-input"
                        />
                        <span className="checkbox-text" style={{ fontSize: '0.88em' }}>Auto-set Start Coords from first RealtimeIRL GPS signal when starting stream</span>
                      </label>
                    </div>
                  </div>
                ) : (
                  /* Manual Mode Distance Controls */
                  <div className="setting-group" style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '16px', borderRadius: '10px', marginBottom: '16px' }}>
                    <label className="group-label" style={{ marginBottom: '12px', color: '#00ff66', fontWeight: 'bold' }}>⚡ Distance Controls</label>
                    
                    {/* Current & Goal Inputs */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '14px', marginBottom: '16px' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.85em', opacity: 0.8, marginBottom: '6px' }}>Current Distance</label>
                        <input
                          type="number"
                          step="0.1"
                          min="0"
                          value={settings.distanceCurrent ?? 154}
                          onChange={(e) => handleSettingsChange({ distanceCurrent: parseFloat(e.target.value) || 0 })}
                          className="text-input"
                          style={{ width: '100%', fontSize: '1.1em', fontWeight: 'bold' }}
                        />
                      </div>

                      <div>
                        <label style={{ display: 'block', fontSize: '0.85em', opacity: 0.8, marginBottom: '6px' }}>Goal Distance</label>
                        <input
                          type="number"
                          step="0.1"
                          min="0.1"
                          value={settings.distanceGoal ?? 378}
                          onChange={(e) => handleSettingsChange({ distanceGoal: parseFloat(e.target.value) || 1 })}
                          className="text-input"
                          style={{ width: '100%', fontSize: '1.1em', fontWeight: 'bold' }}
                        />
                      </div>

                      <div>
                        <label style={{ display: 'block', fontSize: '0.85em', opacity: 0.8, marginBottom: '6px' }}>Distance Unit</label>
                        <select
                          value={settings.distanceUnit || 'mi'}
                          onChange={(e) => handleSettingsChange({ distanceUnit: e.target.value as 'mi' | 'km' | 'm' })}
                          className="text-input"
                          style={{ width: '100%' }}
                        >
                          <option value="mi">Miles (mi)</option>
                          <option value="km">Kilometers (km)</option>
                          <option value="m">Meters (m)</option>
                        </select>
                      </div>
                    </div>

                    {/* Quick Distance Add Buttons */}
                    <div>
                      <label style={{ display: 'block', fontSize: '0.8em', opacity: 0.7, marginBottom: '6px' }}>Quick Add Distance:</label>
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        {[0.1, 0.5, 1.0, 5.0, 10.0].map((inc) => (
                          <button
                            key={inc}
                            className="btn btn-secondary btn-small"
                            onClick={() => handleSettingsChange({ distanceCurrent: Math.round(((settings.distanceCurrent || 0) + inc) * 10) / 10 })}
                            style={{ padding: '6px 12px', fontWeight: 'bold' }}
                          >
                            +{inc} {settings.distanceUnit || 'mi'}
                          </button>
                        ))}
                        <button
                          className="btn btn-primary btn-small"
                          disabled={isTestingFillAnimation}
                          onClick={runTestFillAnimation}
                          style={{ padding: '6px 12px', fontWeight: 'bold', background: '#00ff66', color: '#000' }}
                        >
                          {isTestingFillAnimation ? '⏳ Filling Bar...' : '🎬 Test Fill Animation'}
                        </button>
                        <button
                          className="btn btn-danger btn-small"
                          onClick={() => {
                            handleSettingsChange({
                              distanceCurrent: 0,
                              distanceResetTimestamp: Date.now(),
                            });
                            setToast({ type: 'saved', message: 'Distance & Auto-GPS counter reset to 0!' });
                            setTimeout(() => setToast(null), 2500);
                          }}
                          style={{ padding: '6px 12px' }}
                        >
                          Reset to 0
                        </button>
                      </div>
                    </div>

                    {/* Auto GPS Checkbox */}
                    <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={settings.distanceAutoGps ?? false}
                          onChange={(e) => handleSettingsChange({ distanceAutoGps: e.target.checked })}
                          className="checkbox-input"
                        />
                        <span className="checkbox-text" style={{ fontSize: '0.9em' }}>Auto-increment distance from live GPS movement</span>
                      </label>
                    </div>
                  </div>
                )}

                {/* Customization: Title & Icon */}
                <div className="setting-group" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px' }}>
                  <div>
                    <label className="group-label">Title / Subtitle Label</label>
                    <input
                      type="text"
                      placeholder="Leave blank for no title (e.g. DAY 6/14)"
                      value={settings.distanceTitle || ''}
                      onChange={(e) => handleSettingsChange({ distanceTitle: e.target.value })}
                      className="text-input"
                      style={{ width: '100%' }}
                    />
                  </div>

                  <div>
                    <label className="group-label">Activity Icon</label>
                    <div style={{ display: 'flex', gap: '8px' }}>
                      <input
                        type="text"
                        placeholder="🛼"
                        value={settings.distanceIcon || ''}
                        onChange={(e) => handleSettingsChange({ distanceIcon: e.target.value })}
                        className="text-input"
                        style={{ width: '60px', textAlign: 'center', fontSize: '1.2em' }}
                      />
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', flex: 1 }}>
                        {['🛼', '🚶', '🏃', '🚲', '🥾', '📍', '🏆'].map((presetIcon) => (
                          <button
                            key={presetIcon}
                            className={`btn btn-small ${settings.distanceIcon === presetIcon ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => handleSettingsChange({ distanceIcon: presetIcon })}
                            style={{ padding: '4px 8px', fontSize: '1.1em' }}
                          >
                            {presetIcon}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Style & Color Theme */}
                <div className="setting-group" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px' }}>
                  <div>
                    <label className="group-label">Color Accent</label>
                    <select
                      value={settings.distanceColor || 'neon-green'}
                      onChange={(e) => handleSettingsChange({ distanceColor: e.target.value as any })}
                      className="text-input"
                      style={{ width: '100%' }}
                    >
                      <option value="neon-green">🟢 Neon Green (Default)</option>
                      <option value="electric-blue">🔵 Electric Blue</option>
                      <option value="cyber-pink">🩷 Cyber Pink</option>
                      <option value="sunset-orange">🟠 Sunset Orange</option>
                      <option value="gold">🟡 Gold / Trophy</option>
                    </select>
                  </div>

                  <div>
                    <label className="group-label">Visual Style</label>
                    <select
                      value={settings.distanceStyle || 'default'}
                      onChange={(e) => handleSettingsChange({ distanceStyle: e.target.value as any })}
                      className="text-input"
                      style={{ width: '100%' }}
                    >
                      <option value="default">✨ Glass Pill (Standard)</option>
                      <option value="compact">⚡ Compact Pill</option>
                      <option value="cyberpunk">🤖 Cyberpunk Neon HUD</option>
                      <option value="minimal-bar">🧹 Minimal Slim Bar</option>
                      <option value="borderless">🔲 Borderless Glass</option>
                      <option value="no-background">👻 Frameless (Transparent)</option>
                    </select>
                  </div>

                  <div>
                    <label className="group-label">Font Style</label>
                    <select
                      value={settings.distanceFont || 'default'}
                      onChange={(e) => handleSettingsChange({ distanceFont: e.target.value as any })}
                      className="text-input"
                      style={{ width: '100%' }}
                    >
                      <option value="default">Default Monospace</option>
                      <option value="neon">Playful (Comic)</option>
                      <option value="retro">Retro Arcade Pixel</option>
                      <option value="bold">Bold Thick</option>
                      <option value="impact">Impact Condensed</option>
                    </select>
                  </div>

                  <div>
                    <label className="group-label">Overlay Labels</label>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <label className="checkbox-label" style={{ padding: '8px 12px', background: 'rgba(255,255,255,0.05)', border: '1px solid var(--border-color)', borderRadius: '6px', display: 'flex', alignItems: 'center', cursor: 'pointer', margin: 0 }}>
                        <input
                          type="checkbox"
                          checked={settings.distanceShowCurrentLocation ?? true}
                          onChange={(e) => handleSettingsChange({ distanceShowCurrentLocation: e.target.checked })}
                          className="checkbox-input"
                        />
                        <span className="checkbox-text" style={{ fontSize: '0.85em', color: '#fff' }}>
                          Include Live Current Area (IN: ...)
                        </span>
                      </label>
                      <label className="checkbox-label" style={{ padding: '8px 12px', background: 'rgba(255,255,255,0.05)', border: '1px solid var(--border-color)', borderRadius: '6px', display: 'flex', alignItems: 'center', cursor: 'pointer', margin: 0 }}>
                        <input
                          type="checkbox"
                          checked={settings.distanceShowRemaining ?? true}
                          onChange={(e) => handleSettingsChange({ distanceShowRemaining: e.target.checked })}
                          className="checkbox-input"
                        />
                        <span className="checkbox-text" style={{ fontSize: '0.85em', color: '#fff' }}>
                          Show Remaining Distance (e.g. 2.4 mi left)
                        </span>
                      </label>
                    </div>
                  </div>
                </div>

                {/* Scale and Position Controls */}
                <div className="setting-group">
                  <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '14px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                    {/* Scale Control */}
                    <div style={{ flex: 1, minWidth: '150px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Scale</label>
                        <span style={{ fontSize: '0.85em', fontWeight: 'bold' }}>{Math.round((settings.distanceScale || 1) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0.5"
                        max="2.0"
                        step="0.05"
                        value={settings.distanceScale || 1}
                        onChange={(e) => handleSettingsChange({ distanceScale: parseFloat(e.target.value) })}
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Position Controls (D-Pad) */}
                    <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>
                        Position ({settings.distanceX || 0}, {settings.distanceY || 0})
                      </label>

                      {/* Up Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ distanceY: (settings.distanceY || 0) - 10 })}
                      >
                        ▲
                      </button>

                      {/* Left, Reset, Right */}
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ distanceX: (settings.distanceX || 0) - 10 })}
                        >
                          ◀
                        </button>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ distanceX: 0, distanceY: 0, distanceScale: 1 })}
                        >
                          Reset
                        </button>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ distanceX: (settings.distanceX || 0) + 10 })}
                        >
                          ▶
                        </button>
                      </div>

                      {/* Down Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ distanceY: (settings.distanceY || 0) + 10 })}
                      >
                        ▼
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </CollapsibleSection>

          {/* Donation Goals & StreamElements Section */}
          <CollapsibleSection
            id="donation"
            title="Donation Goals & StreamElements"
            icon="💰"
            hidden={!isSectionVisible('donation')}
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showDonationGoals ?? false}
                  onChange={(e) => handleSettingsChange({ showDonationGoals: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Show on overlay</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('donation')}
            onToggle={() => toggleSection('donation')}
          >

            {settings.showDonationGoals && (
              <>
                <div className="setting-group" style={{ marginBottom: '16px' }}>
                  <label className="input-label" style={{ fontSize: '0.85em', display: 'block' }}>Custom Goal Prefix Text</label>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <input
                      type="text"
                      className="text-input"
                      value={settings.donoGoalText ?? 'DONO GOAL:'}
                      onChange={(e) => handleSettingsChange({ donoGoalText: e.target.value })}
                      placeholder="e.g. DONO GOAL: or leave empty to hide"
                      style={{ flex: 1, padding: '8px', fontSize: '0.9em' }}
                    />
                  </div>
                  <p className="setting-description" style={{ marginLeft: '28px', fontSize: '0.8em', opacity: 0.6, marginTop: '4px' }}>
                    This text appears before the goal name. Clear it to remove the prefix entirely.
                  </p>
                </div>

                {/* Scale & Position Controls */}
                <div className="setting-group" style={{ borderBottom: '1px solid var(--border-color)', paddingBottom: '16px', marginBottom: '16px' }}>
                  <h3 style={{ fontSize: '1.05em', marginBottom: '12px', opacity: 0.9 }}>Layout & Scale</h3>
                  <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                    {/* Scale Control */}
                    <div style={{ flex: 1, minWidth: '150px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Overlay Scale</label>
                        <span style={{ fontSize: '0.85em' }}>{Math.round((settings.donationGoalsScale || 1) * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min="0.3"
                        max="3.0"
                        step="0.1"
                        value={settings.donationGoalsScale || 1}
                        onChange={(e) => handleSettingsChange({ donationGoalsScale: parseFloat(e.target.value) })}
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Position Controls (D-Pad) */}
                    <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>Position ({settings.donationGoalsX || 0}, {settings.donationGoalsY || 0})</label>
                      
                      {/* Up Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ donationGoalsY: (settings.donationGoalsY || 0) - 10 })}
                      >
                        ▲
                      </button>

                      {/* Left, Reset, Right */}
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ donationGoalsX: (settings.donationGoalsX || 0) - 10 })}
                        >
                          ◀
                        </button>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ donationGoalsX: 0, donationGoalsY: 0 })}
                        >
                          Reset
                        </button>
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ donationGoalsX: (settings.donationGoalsX || 0) + 10 })}
                        >
                          ▶
                        </button>
                      </div>

                      {/* Down Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ donationGoalsY: (settings.donationGoalsY || 0) + 10 })}
                      >
                        ▼
                      </button>
                    </div>
                  </div>
                </div>



                {/* Goals List & Creator */}
                <div className="setting-group">
                  <h3 style={{ fontSize: '1.05em', marginBottom: '12px', opacity: 0.9 }}>Goals List</h3>
                  
                  {/* Create Goal Input Form */}
                  <div style={{ display: 'flex', gap: '8px', marginBottom: '16px', flexWrap: 'wrap', alignItems: 'flex-start' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 2, minWidth: '150px' }}>
                      <label className="input-label" style={{ fontSize: '0.8em' }}>Goal Name</label>
                      <input
                        type="text"
                        placeholder="e.g. Sub Goal, New Mic"
                        className="text-input"
                        value={newGoalName}
                        onChange={(e) => setNewGoalName(e.target.value)}
                        style={{ width: '100%' }}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: '80px' }}>
                      <label className="input-label" style={{ fontSize: '0.8em' }}>Target ($)</label>
                      <input
                        type="number"
                        placeholder="100"
                        className="text-input"
                        value={newGoalTarget}
                        onChange={(e) => setNewGoalTarget(e.target.value)}
                        style={{ width: '100%' }}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: '80px' }}>
                      <label className="input-label" style={{ fontSize: '0.8em' }}>Starting ($)</label>
                      <input
                        type="number"
                        placeholder="0"
                        className="text-input"
                        value={newGoalCurrent}
                        onChange={(e) => setNewGoalCurrent(e.target.value)}
                        style={{ width: '100%' }}
                      />
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: '100px' }}>
                      <label className="input-label" style={{ fontSize: '0.8em' }}>Disappear (mins)</label>
                      <input
                        type="number"
                        placeholder="0 = Always Show"
                        className="text-input"
                        value={newGoalDuration}
                        onChange={(e) => setNewGoalDuration(e.target.value)}
                        style={{ width: '100%' }}
                      />
                    </div>
                    <button
                      className="btn btn-primary btn-small"
                      style={{ marginTop: '23px' }}
                      onClick={() => {
                        const targetVal = parseFloat(newGoalTarget);
                        const currentVal = parseFloat(newGoalCurrent);
                        const durationVal = parseInt(newGoalDuration);
                        if (newGoalName.trim() && !isNaN(targetVal) && targetVal > 0) {
                          const newGoal = {
                            id: Date.now().toString(),
                            name: newGoalName.trim(),
                            goal: targetVal,
                            current: isNaN(currentVal) ? 0 : currentVal,
                            duration: isNaN(durationVal) || durationVal < 0 ? 0 : durationVal,
                            lastTriggered: Date.now()
                          };
                          const updatedGoals = [...(settings.donationGoals || []), newGoal];
                          handleSettingsChange({ donationGoals: updatedGoals });
                          setNewGoalName('');
                          setNewGoalTarget('');
                          setNewGoalCurrent('0');
                          setNewGoalDuration('0');
                        }
                      }}
                      disabled={!newGoalName.trim() || !newGoalTarget.trim() || parseFloat(newGoalTarget) <= 0}
                    >
                      Add Goal
                    </button>
                  </div>

                  {/* Goal Listing */}
                  {settings.donationGoals && settings.donationGoals.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {settings.donationGoals.map((g) => (
                        <div
                          key={g.id}
                          className={`todo-item-admin ${g.hidden ? 'item-hidden' : ''}`}
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: '12px',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '12px',
                            background: 'rgba(255,255,255,0.02)',
                            border: '1px solid var(--border-color)',
                            borderRadius: '6px'
                          }}
                        >
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span style={{ fontWeight: 'bold' }}>{g.name}</span>
                              {g.hidden && (
                                <span style={{ fontSize: '0.75em', background: 'rgba(239, 68, 68, 0.2)', color: '#f87171', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>
                                  Hidden
                                </span>
                              )}
                            </div>
                            <span style={{ fontSize: '0.85em', opacity: 0.7 }}>
                              Progress: ${g.current.toLocaleString(undefined, { minimumFractionDigits: g.current % 1 !== 0 ? 2 : 0, maximumFractionDigits: 2 })} / ${g.goal.toLocaleString(undefined, { minimumFractionDigits: g.goal % 1 !== 0 ? 2 : 0, maximumFractionDigits: 2 })}
                            </span>
                            <span style={{ fontSize: '0.75em', opacity: 0.6 }}>
                              Auto-hide: {g.duration && g.duration > 0 ? (() => {
                                const lastTriggered = g.lastTriggered || 0;
                                const durationMs = g.duration * 60 * 1000;
                                const elapsed = timeTick - lastTriggered;
                                const remaining = Math.max(0, durationMs - elapsed);
                                if (remaining > 0) {
                                  const totalSecs = Math.ceil(remaining / 1000);
                                  const mins = Math.floor(totalSecs / 60);
                                  const secs = totalSecs % 60;
                                  return `${g.duration} min${g.duration > 1 ? 's' : ''} (⏱️ ${mins}:${secs.toString().padStart(2, '0')} left)`;
                                }
                                return `${g.duration} min${g.duration > 1 ? 's' : ''} (Hidden)`;
                              })() : 'Always Show'}
                            </span>
                          </div>
                          <div className="todo-actions" style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                            <button
                              className={`todo-visibility-btn ${g.hidden ? 'hidden-item' : ''}`}
                              onClick={() => {
                                const updatedGoals = settings.donationGoals!.map(item =>
                                  item.id === g.id ? { ...item, hidden: !item.hidden } : item
                                );
                                handleSettingsChange({ donationGoals: updatedGoals });
                              }}
                              title={g.hidden ? 'Show on overlay' : 'Hide from overlay'}
                              aria-label={g.hidden ? 'Show on overlay' : 'Hide from overlay'}
                            >
                              {g.hidden ? '🚫' : '👁️'}
                            </button>
                            <button
                              className="todo-edit-btn"
                              onClick={() => {
                                const newAmountStr = prompt(`Update current progress for "${g.name}":`, g.current.toString());
                                if (newAmountStr !== null) {
                                  const newAmount = parseFloat(newAmountStr);
                                  if (!isNaN(newAmount) && newAmount >= 0) {
                                    const updatedGoals = settings.donationGoals!.map(item =>
                                      item.id === g.id ? { 
                                        ...item, 
                                        current: newAmount,
                                      } : item
                                    );
                                    handleSettingsChange({ donationGoals: updatedGoals });
                                  }
                                }
                              }}
                              title="Edit Goal Progress ($)"
                              aria-label="Edit Goal Progress"
                            >
                              ✏️
                            </button>
                            <button
                              className="todo-action-btn"
                              onClick={() => {
                                const newDurationStr = prompt(`Update auto-hide timer in minutes for "${g.name}" (0 = Always Show):`, (g.duration || 0).toString());
                                if (newDurationStr !== null) {
                                  const newDuration = parseInt(newDurationStr);
                                  const validDuration = isNaN(newDuration) || newDuration < 0 ? 0 : newDuration;
                                  const updatedGoals = settings.donationGoals!.map(item =>
                                    item.id === g.id ? { 
                                      ...item, 
                                      duration: validDuration,
                                      lastTriggered: validDuration > 0 ? Date.now() : item.lastTriggered
                                    } : item
                                  );
                                  handleSettingsChange({ donationGoals: updatedGoals });
                                }
                              }}
                              title="Edit Auto-Hide Duration (Timer in mins)"
                              aria-label="Edit Auto-Hide Duration"
                            >
                              ⏱️
                            </button>
                            <button
                              className="todo-action-btn"
                              onClick={() => {
                                if (confirm(`Are you sure you want to reset the progress for "${g.name}" to 0?`)) {
                                  const updatedGoals = settings.donationGoals!.map(item =>
                                    item.id === g.id ? { ...item, current: 0 } : item
                                  );
                                  handleSettingsChange({ donationGoals: updatedGoals });
                                }
                              }}
                              title="Reset Progress to 0"
                              aria-label="Reset Progress"
                            >
                              🔄
                            </button>
                            <button
                              className="todo-delete-btn"
                              onClick={() => {
                                if (confirm(`Are you sure you want to delete the goal "${g.name}"?`)) {
                                  const updatedGoals = settings.donationGoals!.filter(item => item.id !== g.id);
                                  handleSettingsChange({ donationGoals: updatedGoals });
                                }
                              }}
                              title="Delete Goal"
                              aria-label="Delete Goal"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ textAlign: 'center', opacity: 0.5, fontSize: '0.9em', padding: '16px' }}>
                      No active donation goals. Create one above!
                    </div>
                  )}
                </div>
              </>
            )}
          </CollapsibleSection>

          {/* Sub Goals Section */}
          <CollapsibleSection
            id="subgoals"
            title="Twitch Sub Goals"
            icon="🔔"
            hidden={!isSectionVisible('subgoals')}
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showSubGoals ?? false}
                  onChange={(e) => handleSettingsChange({ showSubGoals: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Show on overlay</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('subgoals')}
            onToggle={() => toggleSection('subgoals')}
          >

            {settings.showSubGoals && (
              <>
                
                <div className="settings-grid">
                  {/* Total Sub Goal */}
                  <div className="setting-group">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                      <label style={{ margin: 0, fontWeight: 'bold' }}>Total Sub Goal:</label>
                      <label className="checkbox-label" style={{ fontSize: '0.85em' }}>
                        <input
                          type="checkbox"
                          checked={settings.showTotalSubGoal ?? true}
                          onChange={(e) => handleSettingsChange({ showTotalSubGoal: e.target.checked })}
                          className="checkbox-input"
                        />
                        Show
                      </label>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0 }}
                        onClick={() => handleSettingsChange({ totalSubGoal: Math.max(1, (settings.totalSubGoal || 100) - 1) })}
                      >-</button>
                      <input
                        type="number"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        className="text-input"
                        style={{ textAlign: 'center', fontSize: '1.1em', fontWeight: 'bold', height: '42px', flex: 1 }}
                        value={settings.totalSubGoal === 0 ? '' : (settings.totalSubGoal ?? 50)}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => {
                          const v = e.target.value;
                          handleSettingsChange({ totalSubGoal: v === '' ? 0 : Math.max(0, parseInt(v, 10) || 0) });
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0 }}
                        onClick={() => handleSettingsChange({ totalSubGoal: (settings.totalSubGoal || 50) + 1 })}
                      >+</button>
                      <button
                        type="button"
                        className="btn btn-primary btn-small"
                        style={{ padding: '0 10px', height: '42px', fontSize: '0.85em', fontWeight: 'bold', background: 'rgba(145, 70, 255, 0.2)', border: '1px solid #9146FF', color: '#a970ff' }}
                        onClick={() => handleSettingsChange({ totalSubGoal: (settings.totalSubGoal || 50) + 5 })}
                      >+5</button>
                    </div>
                  </div>

                  {/* Current Total Subs */}
                  <div className="setting-group">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <label style={{ margin: 0, fontWeight: 'bold' }}>Current Total Subs:</label>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={!!settings.twitchToken}
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0, opacity: settings.twitchToken ? 0.5 : 1 }}
                        onClick={() => handleSettingsChange({ totalSubCurrent: Math.max(0, (settings.totalSubCurrent || 0) - 1) })}
                      >-</button>
                      <input
                        type="number"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        className="text-input"
                        value={settings.totalSubCurrent === 0 ? '' : (settings.totalSubCurrent ?? 0)}
                        disabled={!!settings.twitchToken}
                        style={{ 
                          textAlign: 'center',
                          fontSize: '1.1em',
                          fontWeight: 'bold',
                          height: '42px',
                          flex: 1,
                          opacity: settings.twitchToken ? 0.5 : 1, 
                          cursor: settings.twitchToken ? 'not-allowed' : 'text',
                          backgroundColor: settings.twitchToken ? 'rgba(255,255,255,0.05)' : undefined
                        }}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => {
                          const v = e.target.value;
                          handleSettingsChange({ totalSubCurrent: v === '' ? 0 : Math.max(0, parseInt(v, 10) || 0) });
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={!!settings.twitchToken}
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0, opacity: settings.twitchToken ? 0.5 : 1 }}
                        onClick={() => handleSettingsChange({ totalSubCurrent: (settings.totalSubCurrent || 0) + 1 })}
                      >+</button>
                      <button
                        type="button"
                        className="btn btn-primary btn-small"
                        disabled={!!settings.twitchToken}
                        style={{ padding: '0 10px', height: '42px', fontSize: '0.85em', fontWeight: 'bold', background: 'rgba(145, 70, 255, 0.2)', border: '1px solid #9146FF', color: '#a970ff', opacity: settings.twitchToken ? 0.5 : 1 }}
                        onClick={() => handleSettingsChange({ totalSubCurrent: (settings.totalSubCurrent || 0) + 5 })}
                      >+5</button>
                    </div>
                  </div>

                  {/* Daily Sub Goal */}
                  <div className="setting-group">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                      <label style={{ margin: 0, fontWeight: 'bold' }}>Daily Sub Goal:</label>
                      <label className="checkbox-label" style={{ fontSize: '0.85em' }}>
                        <input
                          type="checkbox"
                          checked={settings.showDailySubGoal ?? true}
                          onChange={(e) => handleSettingsChange({ showDailySubGoal: e.target.checked })}
                          className="checkbox-input"
                        />
                        Show
                      </label>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0 }}
                        onClick={() => handleSettingsChange({ dailySubGoal: Math.max(1, (settings.dailySubGoal || 10) - 1) })}
                      >-</button>
                      <input
                        type="number"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        className="text-input"
                        style={{ textAlign: 'center', fontSize: '1.1em', fontWeight: 'bold', height: '42px', flex: 1 }}
                        value={settings.dailySubGoal === 0 ? '' : (settings.dailySubGoal ?? 10)}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => {
                          const v = e.target.value;
                          handleSettingsChange({ dailySubGoal: v === '' ? 0 : Math.max(0, parseInt(v, 10) || 0) });
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0 }}
                        onClick={() => handleSettingsChange({ dailySubGoal: (settings.dailySubGoal || 10) + 1 })}
                      >+</button>
                      <button
                        type="button"
                        className="btn btn-primary btn-small"
                        style={{ padding: '0 10px', height: '42px', fontSize: '0.85em', fontWeight: 'bold', background: 'rgba(145, 70, 255, 0.2)', border: '1px solid #9146FF', color: '#a970ff' }}
                        onClick={() => handleSettingsChange({ dailySubGoal: (settings.dailySubGoal || 10) + 5 })}
                      >+5</button>
                    </div>
                  </div>

                  {/* Current Daily Subs */}
                  <div className="setting-group">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <label style={{ margin: 0, fontWeight: 'bold' }}>Current Daily Subs:</label>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={!!settings.twitchToken}
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0, opacity: settings.twitchToken ? 0.5 : 1 }}
                        onClick={() => handleSettingsChange({ dailySubCurrent: Math.max(0, (settings.dailySubCurrent || 0) - 1) })}
                      >-</button>
                      <input
                        type="number"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        className="text-input"
                        value={settings.dailySubCurrent === 0 ? '' : (settings.dailySubCurrent ?? 0)}
                        disabled={!!settings.twitchToken}
                        style={{ 
                          textAlign: 'center',
                          fontSize: '1.1em',
                          fontWeight: 'bold',
                          height: '42px',
                          flex: 1,
                          opacity: settings.twitchToken ? 0.5 : 1, 
                          cursor: settings.twitchToken ? 'not-allowed' : 'text',
                          backgroundColor: settings.twitchToken ? 'rgba(255,255,255,0.05)' : undefined
                        }}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => {
                          const v = e.target.value;
                          handleSettingsChange({ dailySubCurrent: v === '' ? 0 : Math.max(0, parseInt(v, 10) || 0) });
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={!!settings.twitchToken}
                        style={{ minWidth: '40px', height: '42px', fontSize: '1.2em', fontWeight: 'bold', padding: 0, opacity: settings.twitchToken ? 0.5 : 1 }}
                        onClick={() => handleSettingsChange({ dailySubCurrent: (settings.dailySubCurrent || 0) + 1 })}
                      >+</button>
                      <button
                        type="button"
                        className="btn btn-primary btn-small"
                        disabled={!!settings.twitchToken}
                        style={{ padding: '0 10px', height: '42px', fontSize: '0.85em', fontWeight: 'bold', background: 'rgba(145, 70, 255, 0.2)', border: '1px solid #9146FF', color: '#a970ff', opacity: settings.twitchToken ? 0.5 : 1 }}
                        onClick={() => handleSettingsChange({ dailySubCurrent: (settings.dailySubCurrent || 0) + 5 })}
                      >+5</button>
                    </div>
                  </div>
                </div>
              
              {/* Scale & Position Controls */}
              <div className="setting-group" style={{ marginTop: '16px', borderTop: '1px solid var(--border-color)', paddingTop: '16px' }}>
                <h3 style={{ fontSize: '1.05em', marginBottom: '12px', opacity: 0.9 }}>Layout & Scale</h3>
                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                  {/* Style Control */}
                  <div style={{ flex: '1 1 180px', minWidth: '175px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Display Style</label>
                    </div>
                    <select
                      value={settings.subGoalsStyle || 'default'}
                      onChange={(e) => handleSettingsChange({ subGoalsStyle: e.target.value as any })}
                      className="custom-select-input"
                      style={{ width: '100%', height: '38px' }}
                    >
                      <option value="default">Show Bars</option>
                      <option value="no-bars">Hide Bars (Text Only)</option>
                    </select>
                  </div>

                  {/* Font Control */}
                  <div style={{ flex: '1 1 170px', minWidth: '165px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Font Style</label>
                    </div>
                    <select
                      value={settings.subGoalsFont || 'default'}
                      onChange={(e) => handleSettingsChange({ subGoalsFont: e.target.value as any })}
                      className="custom-select-input"
                      style={{ width: '100%', height: '38px' }}
                    >
                      <option value="default">Default Font</option>
                      <option value="neon" style={{ fontFamily: '"Comic Sans MS", cursive, sans-serif' }}>Playful (Comic)</option>
                      <option value="retro" style={{ fontFamily: '"Courier New", Courier, monospace' }}>Retro (Monospace)</option>
                      <option value="bold" style={{ fontWeight: 'bold' }}>Bold (Thick)</option>
                      <option value="impact" style={{ fontFamily: 'Impact, sans-serif' }}>Impact (Condensed)</option>
                    </select>
                  </div>

                  {/* Background Toggle for Sub Goals */}
                  <div style={{ flex: '0 0 140px', minWidth: '130px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Background</label>
                    </div>
                    <label className="checkbox-label" style={{ padding: '6px 12px', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '6px', display: 'flex', alignItems: 'center', cursor: 'pointer', height: '38px' }}>
                      <input
                        type="checkbox"
                        checked={settings.subGoalsShowBackground ?? true}
                        onChange={(e) => handleSettingsChange({ subGoalsShowBackground: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text" style={{ fontSize: '0.88em', color: '#fff' }}>Show Box</span>
                    </label>
                  </div>

                  {/* Text Stroke Control */}
                  <div style={{ flex: '0 0 140px', minWidth: '130px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Text Outline</label>
                    </div>
                    <label className="checkbox-label" style={{ padding: '6px 12px', background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '6px', display: 'flex', alignItems: 'center', cursor: 'pointer', height: '38px' }}>
                      <input
                        type="checkbox"
                        checked={settings.subGoalsShowStroke ?? true}
                        onChange={(e) => handleSettingsChange({ subGoalsShowStroke: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text" style={{ fontSize: '0.88em', color: '#fff' }}>Drop Shadow</span>
                    </label>
                  </div>

                  {/* Scale Control */}
                  <div style={{ flex: 1, minWidth: '150px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Overlay Scale</label>
                      <span style={{ fontSize: '0.85em' }}>{Math.round((settings.subGoalsScale || 1) * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min="0.3"
                      max="3.0"
                      step="0.1"
                      value={settings.subGoalsScale || 1}
                      onChange={(e) => handleSettingsChange({ subGoalsScale: parseFloat(e.target.value) })}
                      style={{ width: '100%' }}
                    />
                  </div>

                  {/* Position Controls (D-Pad) */}
                  <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                    <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>Position ({settings.subGoalsX || 0}, {settings.subGoalsY || 0})</label>
                    
                    {/* Up Button */}
                    <button
                      className="btn btn-secondary btn-small"
                      style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                      onClick={() => handleSettingsChange({ subGoalsY: (settings.subGoalsY || 0) - 10 })}
                    >
                      ▲
                    </button>

                    {/* Left, Reset, Right */}
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ subGoalsX: (settings.subGoalsX || 0) - 10 })}
                      >
                        ◀
                      </button>
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ subGoalsX: 0, subGoalsY: 0 })}
                      >
                        Reset
                      </button>
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ subGoalsX: (settings.subGoalsX || 0) + 10 })}
                      >
                        ▶
                      </button>
                    </div>

                    {/* Down Button */}
                    <button
                      className="btn btn-secondary btn-small"
                      style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                      onClick={() => handleSettingsChange({ subGoalsY: (settings.subGoalsY || 0) + 10 })}
                    >
                      ▼
                    </button>
                  </div>
                </div>
              </div>
            </>
            )}
          </CollapsibleSection>

          {/* Subathon / Stream Countdown Timer Section */}
          <CollapsibleSection
            id="countdown"
            title="Subathon / Countdown Timer"
            icon="⏱️"
            hidden={!isSectionVisible('countdown')}
            badge={
              settings.showCountdown ? (
                <span style={{
                  fontSize: '0.78em',
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: settings.countdownIsRunning ? 'rgba(34, 197, 94, 0.2)' : 'rgba(148, 163, 184, 0.2)',
                  color: settings.countdownIsRunning ? '#4ade80' : '#cbd5e1',
                  border: `1px solid ${settings.countdownIsRunning ? 'rgba(34, 197, 94, 0.4)' : 'rgba(148, 163, 184, 0.35)'}`,
                  fontWeight: 'bold',
                  fontVariantNumeric: 'tabular-nums',
                }}>
                  {settings.countdownIsRunning ? 'LIVE ' : 'PAUSED '}{formatSecondsClock(countdownLiveSec)}
                </span>
              ) : null
            }
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showCountdown ?? false}
                  onChange={(e) => handleSettingsChange({ showCountdown: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Show on overlay</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('countdown')}
            onToggle={() => toggleSection('countdown')}
          >
            {!settings.showCountdown && (
              <p className="setting-description" style={{ margin: 0, opacity: 0.75 }}>
                Toggle &ldquo;Show on overlay&rdquo; above to display the Subathon Countdown Timer and configure auto-time for Subs &amp; Donations.
              </p>
            )}

            {settings.showCountdown && (() => {
              const startTotalSec = Math.max(0, Math.round(settings.countdownStartSeconds ?? 3600));
              const startH = Math.floor(startTotalSec / 3600);
              const startM = Math.floor((startTotalSec % 3600) / 60);
              const startS = startTotalSec % 60;

              const updateStartHMS = (h: number, m: number, s: number) => {
                const nextStart = Math.max(0, Math.min(8640000, Math.max(0, h) * 3600 + Math.max(0, m) * 60 + Math.max(0, s)));
                const prevPaused = settings.countdownPausedRemainingMs ?? (startTotalSec * 1000);
                // If paused at exact start time, keep remaining readout synced too
                if (!settings.countdownIsRunning && Math.abs(prevPaused - startTotalSec * 1000) < 1500) {
                  handleSettingsChange({
                    countdownStartSeconds: nextStart,
                    countdownPausedRemainingMs: nextStart * 1000,
                    countdownStateUpdatedAt: Date.now(),
                  });
                } else {
                  handleSettingsChange({ countdownStartSeconds: nextStart });
                }
              };

              const subSec = Math.max(0, Math.round(settings.countdownSubSeconds ?? 60));
              const donoSec = Math.max(0, Math.round(settings.countdownDonoSeconds ?? 30));

              return (
                <>
                  {/* Live Preview + Playback Controls */}
                  <div style={{ marginBottom: '18px', padding: '16px', background: 'rgba(0, 0, 0, 0.42)', borderRadius: '12px', border: '1px solid rgba(255, 255, 255, 0.1)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '14px' }}>
                      <span style={{ fontSize: '0.82em', fontWeight: 'bold', color: 'rgba(255, 255, 255, 0.65)', letterSpacing: '0.06em' }}>
                        LIVE COUNTDOWN PREVIEW
                      </span>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => triggerCountdownPreviewBurst('sub')}
                          style={{ padding: '4px 10px', fontSize: '0.8em', fontWeight: 'bold', background: 'rgba(168, 85, 247, 0.25)', border: '1px solid #a855f7', color: '#e9d5ff' }}
                        >
                          🎬 Test Sub Anim
                        </button>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => triggerCountdownPreviewBurst('donation')}
                          style={{ padding: '4px 10px', fontSize: '0.8em', fontWeight: 'bold', background: 'rgba(34, 197, 94, 0.22)', border: '1px solid #22c55e', color: '#bbf7d0' }}
                        >
                          🎬 Test Dono Anim
                        </button>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => triggerCountdownPreviewBurst('manual')}
                          style={{ padding: '4px 10px', fontSize: '0.8em', fontWeight: 'bold', background: 'rgba(34, 211, 238, 0.2)', border: '1px solid #22d3ee', color: '#cffafe' }}
                        >
                          🎬 Test Manual Anim
                        </button>
                      </div>
                    </div>

                    <div style={{ padding: '14px 12px 52px', display: 'flex', justifyContent: 'center', alignItems: 'center', overflowX: 'visible' }}>
                      <CountdownTimer
                        visible={true}
                        title={settings.countdownTitle ?? 'SUBATHON'}
                        isRunning={Boolean(settings.countdownIsRunning)}
                        endTimestamp={settings.countdownEndTimestamp ?? null}
                        pausedRemainingMs={settings.countdownPausedRemainingMs}
                        startSeconds={startTotalSec}
                        design={(settings.countdownDesign as CountdownDesign) || 'glass'}
                        color={(settings.countdownColor as CountdownColor) || 'cyan'}
                        position={(settings.countdownPosition as CountdownPosition) || 'top-center'}
                        showBackground={settings.countdownShowBackground ?? true}
                        lastAddEvent={countdownDemoBurst || settings.countdownLastAddEvent || null}
                        isDemo={true}
                      />
                    </div>

                    {/* Start / Pause / Reset Bar */}
                    <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap', paddingTop: '6px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
                      {settings.countdownIsRunning ? (
                        <button
                          type="button"
                          disabled={countdownActionBusy}
                          onClick={() => handleCountdownAction({ action: 'pause' })}
                          className="btn"
                          style={{ minWidth: '140px', padding: '9px 18px', fontWeight: 'bold', background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#000' }}
                        >
                          ⏸ Pause Timer
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={countdownActionBusy}
                          onClick={() => handleCountdownAction({ action: 'start' })}
                          className="btn"
                          style={{ minWidth: '140px', padding: '9px 18px', fontWeight: 'bold', background: 'linear-gradient(135deg, #22c55e, #16a34a)', color: '#000' }}
                        >
                          ▶ Start Timer
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={countdownActionBusy}
                        onClick={() => handleCountdownAction({ action: 'reset', startSeconds: startTotalSec })}
                        className="btn btn-secondary"
                        style={{ minWidth: '160px', padding: '9px 16px', fontWeight: 'bold' }}
                      >
                        ↺ Reset to {formatSecondsClock(startTotalSec)}
                      </button>
                    </div>
                  </div>

                  {/* Start Countdown Duration Setup */}
                  <div className="setting-group" style={{ background: 'rgba(255, 255, 255, 0.04)', padding: '16px', borderRadius: '10px', marginBottom: '16px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                      <label className="group-label" style={{ margin: 0, color: '#38bdf8', fontWeight: 'bold' }}>
                        🏁 Start Countdown Duration
                      </label>
                      <span style={{ fontSize: '0.82em', opacity: 0.75 }}>
                        Start value: <strong>{formatSecondsClock(startTotalSec)}</strong>
                      </span>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(80px, 1fr))', gap: '10px', marginBottom: '12px' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.78em', opacity: 0.75, marginBottom: '4px' }}>Hours</label>
                        <input
                          type="number"
                          min="0"
                          max="999"
                          value={startH}
                          onChange={(e) => updateStartHMS(parseInt(e.target.value, 10) || 0, startM, startS)}
                          className="text-input"
                          style={{ width: '100%', textAlign: 'center', fontWeight: 'bold' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.78em', opacity: 0.75, marginBottom: '4px' }}>Minutes</label>
                        <input
                          type="number"
                          min="0"
                          max="59"
                          value={startM}
                          onChange={(e) => updateStartHMS(startH, Math.min(59, Math.max(0, parseInt(e.target.value, 10) || 0)), startS)}
                          className="text-input"
                          style={{ width: '100%', textAlign: 'center', fontWeight: 'bold' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.78em', opacity: 0.75, marginBottom: '4px' }}>Seconds</label>
                        <input
                          type="number"
                          min="0"
                          max="59"
                          value={startS}
                          onChange={(e) => updateStartHMS(startH, startM, Math.min(59, Math.max(0, parseInt(e.target.value, 10) || 0)))}
                          className="text-input"
                          style={{ width: '100%', textAlign: 'center', fontWeight: 'bold' }}
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.8em', opacity: 0.7, marginRight: '4px' }}>Presets:</span>
                      {[
                        { label: '15m', sec: 900 },
                        { label: '30m', sec: 1800 },
                        { label: '1h', sec: 3600 },
                        { label: '2h', sec: 7200 },
                        { label: '4h', sec: 14400 },
                        { label: '8h', sec: 28800 },
                        { label: '12h', sec: 43200 },
                        { label: '24h', sec: 86400 },
                      ].map((p) => (
                        <button
                          key={p.label}
                          type="button"
                          className={`btn btn-small ${startTotalSec === p.sec ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => handleCountdownAction({ action: 'reset', startSeconds: p.sec })}
                          style={{ padding: '4px 10px', fontSize: '0.82em', fontWeight: 'bold' }}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Manual Add / Subtract Time Controls */}
                  <div className="setting-group" style={{ background: 'rgba(34, 211, 238, 0.05)', border: '1px solid rgba(34, 211, 238, 0.2)', padding: '16px', borderRadius: '10px', marginBottom: '16px' }}>
                    <label className="group-label" style={{ marginBottom: '10px', color: '#22d3ee', fontWeight: 'bold' }}>
                      ➕ Manually Add / Adjust Time (Triggers Overlay Animation)
                    </label>

                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '12px' }}>
                      {[
                        { label: '+30s', sec: 30, neg: false },
                        { label: '+1m', sec: 60, neg: false },
                        { label: '+2m', sec: 120, neg: false },
                        { label: '+5m', sec: 300, neg: false },
                        { label: '+10m', sec: 600, neg: false },
                        { label: '+30m', sec: 1800, neg: false },
                        { label: '+1h', sec: 3600, neg: false },
                        { label: '-1m', sec: -60, neg: true },
                        { label: '-5m', sec: -300, neg: true },
                      ].map((btn) => (
                        <button
                          key={btn.label}
                          type="button"
                          disabled={countdownActionBusy}
                          onClick={() =>
                            handleCountdownAction({
                              action: 'add',
                              seconds: btn.sec,
                              source: 'manual',
                              label: btn.neg ? 'Adjusted' : 'Manual Add',
                            })
                          }
                          className={`btn btn-small ${btn.neg ? 'btn-danger' : 'btn-secondary'}`}
                          style={{
                            padding: '6px 11px',
                            minHeight: '34px',
                            fontSize: '0.84em',
                            fontWeight: 'bold',
                            minWidth: '54px',
                            background: btn.neg ? 'rgba(239, 68, 68, 0.2)' : 'rgba(255, 255, 255, 0.1)',
                            border: btn.neg ? '1px solid rgba(239, 68, 68, 0.5)' : '1px solid rgba(255, 255, 255, 0.2)',
                            color: btn.neg ? '#fca5a5' : '#ffffff',
                          }}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(75px, 100px)) 1fr', gap: '8px', alignItems: 'end' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.75em', opacity: 0.75, marginBottom: '4px' }}>Minutes</label>
                        <input
                          type="number"
                          min="0"
                          max="1440"
                          value={countdownCustomMin}
                          onChange={(e) => setCountdownCustomMin(Math.max(0, parseInt(e.target.value, 10) || 0))}
                          className="text-input"
                          style={{ width: '100%', textAlign: 'center', height: '38px' }}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.75em', opacity: 0.75, marginBottom: '4px' }}>Seconds</label>
                        <input
                          type="number"
                          min="0"
                          max="59"
                          value={countdownCustomSec}
                          onChange={(e) => setCountdownCustomSec(Math.min(59, Math.max(0, parseInt(e.target.value, 10) || 0)))}
                          className="text-input"
                          style={{ width: '100%', textAlign: 'center', height: '38px' }}
                        />
                      </div>
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', gridColumn: '1 / -1' }}>
                        <button
                          type="button"
                          disabled={countdownActionBusy || (countdownCustomMin * 60 + countdownCustomSec) <= 0}
                          onClick={() =>
                            handleCountdownAction({
                              action: 'add',
                              seconds: countdownCustomMin * 60 + countdownCustomSec,
                              source: 'manual',
                              label: 'Manual Add',
                            })
                          }
                          className="btn btn-primary btn-small"
                          style={{ flex: '1 1 140px', padding: '8px 14px', minHeight: '38px', fontWeight: 'bold' }}
                        >
                          + Add Custom Time
                        </button>
                        <button
                          type="button"
                          disabled={countdownActionBusy || (countdownCustomMin * 60 + countdownCustomSec) <= 0}
                          onClick={() =>
                            handleCountdownAction({
                              action: 'add',
                              seconds: -(countdownCustomMin * 60 + countdownCustomSec),
                              source: 'manual',
                              label: 'Adjusted',
                            })
                          }
                          className="btn btn-danger btn-small"
                          style={{
                            flex: '0 1 125px',
                            padding: '8px 14px',
                            minHeight: '38px',
                            fontWeight: 'bold',
                            background: 'rgba(239, 68, 68, 0.22)',
                            border: '1px solid rgba(239, 68, 68, 0.55)',
                            color: '#fca5a5',
                          }}
                        >
                          - Subtract
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Auto-Add Time Rules: Subs & Donations */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: '14px', marginBottom: '16px' }}>
                    {/* Sub Auto-Add */}
                    <div className="setting-group" style={{ background: 'rgba(145, 70, 255, 0.08)', border: '1px solid rgba(145, 70, 255, 0.3)', padding: '14px', borderRadius: '10px', marginBottom: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                        <strong style={{ color: '#c084fc', fontSize: '0.95em' }}>⭐ On Every Sub</strong>
                        <label className="checkbox-label" style={{ margin: 0, fontSize: '0.82em' }}>
                          <input
                            type="checkbox"
                            checked={settings.countdownAddOnSub ?? true}
                            onChange={(e) => handleSettingsChange({ countdownAddOnSub: e.target.checked })}
                            className="checkbox-input"
                          />
                          Enabled
                        </label>
                      </div>

                      <div style={{ marginBottom: '8px' }}>
                        <label style={{ display: 'block', fontSize: '0.8em', opacity: 0.8, marginBottom: '4px' }}>
                          Seconds Added per Sub ({formatAddedTimeText(subSec)})
                        </label>
                        <input
                          type="number"
                          min="0"
                          max="86400"
                          value={subSec}
                          disabled={settings.countdownAddOnSub === false}
                          onChange={(e) => handleSettingsChange({ countdownSubSeconds: Math.max(0, parseInt(e.target.value, 10) || 0) })}
                          className="text-input"
                          style={{ width: '100%', fontWeight: 'bold' }}
                        />
                      </div>

                      <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginBottom: '6px' }}>
                        {[
                          { label: '15s', sec: 15 },
                          { label: '30s', sec: 30 },
                          { label: '1m', sec: 60 },
                          { label: '2m', sec: 120 },
                          { label: '5m', sec: 300 },
                          { label: '10m', sec: 600 },
                        ].map((p) => (
                          <button
                            key={p.label}
                            type="button"
                            disabled={settings.countdownAddOnSub === false}
                            className={`btn btn-small ${subSec === p.sec ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => handleSettingsChange({ countdownSubSeconds: p.sec })}
                            style={{ padding: '3px 8px', fontSize: '0.78em' }}
                          >
                            +{p.label}
                          </button>
                        ))}
                      </div>
                      <p style={{ margin: 0, fontSize: '0.74em', opacity: 0.68 }}>
                        Gifted subs multiply automatically (e.g. 5 gifted = 5&times;).
                      </p>
                    </div>

                    {/* Donation / Bits Auto-Add */}
                    <div className="setting-group" style={{ background: 'rgba(34, 197, 94, 0.08)', border: '1px solid rgba(34, 197, 94, 0.28)', padding: '14px', borderRadius: '10px', marginBottom: 0 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                        <strong style={{ color: '#4ade80', fontSize: '0.95em' }}>💸 On Donation / Bits</strong>
                        <label className="checkbox-label" style={{ margin: 0, fontSize: '0.82em' }}>
                          <input
                            type="checkbox"
                            checked={settings.countdownAddOnDonation ?? true}
                            onChange={(e) => handleSettingsChange({ countdownAddOnDonation: e.target.checked })}
                            className="checkbox-input"
                          />
                          Enabled
                        </label>
                      </div>

                      <div style={{ marginBottom: '8px' }}>
                        <label style={{ display: 'block', fontSize: '0.8em', opacity: 0.8, marginBottom: '4px' }}>Rule Mode</label>
                        <select
                          value={settings.countdownDonoRateMode || 'per_dollar'}
                          disabled={settings.countdownAddOnDonation === false}
                          onChange={(e) => handleSettingsChange({ countdownDonoRateMode: e.target.value as CountdownDonoRateMode })}
                          className="text-input"
                          style={{ width: '100%' }}
                        >
                          <option value="per_dollar">Scale per $1 Donated ($5 = 5&times;)</option>
                          <option value="per_donation">Fixed Time per Donation</option>
                        </select>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 96px', gap: '8px', marginBottom: '8px' }}>
                        <div>
                          <label style={{ display: 'block', fontSize: '0.78em', opacity: 0.8, marginBottom: '4px' }}>
                            {settings.countdownDonoRateMode === 'per_donation' ? 'Sec per Dono' : 'Sec per $1'} ({formatAddedTimeText(donoSec)})
                          </label>
                          <input
                            type="number"
                            min="0"
                            max="86400"
                            value={donoSec}
                            disabled={settings.countdownAddOnDonation === false}
                            onChange={(e) => handleSettingsChange({ countdownDonoSeconds: Math.max(0, parseInt(e.target.value, 10) || 0) })}
                            className="text-input"
                            style={{ width: '100%', fontWeight: 'bold' }}
                          />
                        </div>
                        <div>
                          <label style={{ display: 'block', fontSize: '0.78em', opacity: 0.8, marginBottom: '4px' }}>Min ($)</label>
                          <input
                            type="number"
                            min="0"
                            step="0.5"
                            value={settings.countdownDonoMinAmount ?? 1}
                            disabled={settings.countdownAddOnDonation === false}
                            onChange={(e) => handleSettingsChange({ countdownDonoMinAmount: Math.max(0, parseFloat(e.target.value) || 0) })}
                            className="text-input"
                            style={{ width: '100%', textAlign: 'center' }}
                          />
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
                        {[
                          { label: '15s', sec: 15 },
                          { label: '30s', sec: 30 },
                          { label: '1m', sec: 60 },
                          { label: '2m', sec: 120 },
                          { label: '5m', sec: 300 },
                        ].map((p) => (
                          <button
                            key={p.label}
                            type="button"
                            disabled={settings.countdownAddOnDonation === false}
                            className={`btn btn-small ${donoSec === p.sec ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => handleSettingsChange({ countdownDonoSeconds: p.sec })}
                            style={{ padding: '3px 8px', fontSize: '0.78em' }}
                          >
                            +{p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Design Dropdown, Color Accent Dropdown & Position */}
                  <div className="setting-group" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px', marginBottom: '16px' }}>
                    <div>
                      <label className="group-label">Countdown Design</label>
                      <select
                        value={settings.countdownDesign || 'glass'}
                        onChange={(e) => handleSettingsChange({ countdownDesign: e.target.value as CountdownDesign })}
                        className="text-input"
                        style={{ width: '100%' }}
                      >
                        <option value="glass">✨ Frosted Glass Capsule</option>
                        <option value="neon-cyber">⚡ Cyberpunk Neon HUD</option>
                        <option value="broadcast-pill">📡 IRL Broadcast Pill</option>
                        <option value="arcade-retro">👾 Retro Arcade Scoreboard</option>
                        <option value="tactical-hud">🎯 Tactical HUD Brackets</option>
                        <option value="minimal-glow">💫 Minimal Floating Glow</option>
                      </select>
                    </div>

                    <div>
                      <label className="group-label">Accent Color</label>
                      <select
                        value={settings.countdownColor || 'cyan'}
                        onChange={(e) => handleSettingsChange({ countdownColor: e.target.value as CountdownColor })}
                        className="text-input"
                        style={{ width: '100%' }}
                      >
                        <option value="cyan">🩵 Cyan Electric</option>
                        <option value="neon-green">🟢 Neon Green</option>
                        <option value="cyber-pink">🩷 Cyber Pink</option>
                        <option value="sunset-gold">🟡 Sunset Gold</option>
                        <option value="crimson">🔴 Crimson Red</option>
                        <option value="violet">🟣 Twitch Violet</option>
                      </select>
                    </div>

                    <div>
                      <label className="group-label">Screen Anchor Position</label>
                      <select
                        value={settings.countdownPosition || 'top-center'}
                        onChange={(e) => handleSettingsChange({ countdownPosition: e.target.value as CountdownPosition })}
                        className="text-input"
                        style={{ width: '100%' }}
                      >
                        <option value="top-center">⬆️ Top Center</option>
                        <option value="top-left">↖️ Top Left</option>
                        <option value="top-right">↗️ Top Right</option>
                        <option value="bottom-center">⬇️ Bottom Center</option>
                        <option value="bottom-left">↙️ Bottom Left</option>
                        <option value="bottom-right">↘️ Bottom Right</option>
                      </select>
                    </div>

                    <div>
                      <label className="group-label">Timer Title Label</label>
                      <input
                        type="text"
                        placeholder="e.g. SUBATHON (blank hides title)"
                        value={settings.countdownTitle ?? 'SUBATHON'}
                        onChange={(e) => handleSettingsChange({ countdownTitle: e.target.value })}
                        className="text-input"
                        style={{ width: '100%' }}
                      />
                    </div>
                  </div>

                  {/* Card Background + Scale + Position D-Pad */}
                  <div className="setting-group" style={{ marginBottom: 0 }}>
                    <div style={{ marginBottom: '12px' }}>
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={settings.countdownShowBackground ?? true}
                          onChange={(e) => handleSettingsChange({ countdownShowBackground: e.target.checked })}
                          className="checkbox-input"
                        />
                        <span className="checkbox-text">Show Card Background &amp; Border</span>
                      </label>
                    </div>

                    <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                      <div style={{ flex: 1, minWidth: '150px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                          <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Overlay Scale</label>
                          <span style={{ fontSize: '0.85em' }}>{Math.round((settings.countdownScale || 1) * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min="0.3"
                          max="3.0"
                          step="0.1"
                          value={settings.countdownScale || 1}
                          onChange={(e) => handleSettingsChange({ countdownScale: parseFloat(e.target.value) })}
                          style={{ width: '100%' }}
                        />
                      </div>

                      <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>
                          Fine Offset ({settings.countdownX || 0}, {settings.countdownY || 0})
                        </label>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ countdownY: (settings.countdownY || 0) - 10 })}
                        >▲</button>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ countdownX: (settings.countdownX || 0) - 10 })}
                          >◀</button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ countdownX: 0, countdownY: 0 })}
                          >Reset</button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ countdownX: (settings.countdownX || 0) + 10 })}
                          >▶</button>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ countdownY: (settings.countdownY || 0) + 10 })}
                        >▼</button>
                      </div>
                    </div>
                  </div>
                </>
              );
            })()}
          </CollapsibleSection>

          {/* Stream Commands & Collab Shoutouts Section */}
          <CollapsibleSection
            id="shoutout"
            title="Chat Commands & Collab Shoutouts"
            icon="📣"
            hidden={!isSectionVisible('shoutout')}
            isCollapsed={isSectionCollapsed('shoutout')}
            onToggle={() => toggleSection('shoutout')}
          >
            {/* Top Bar: Connection & Navigation */}
            <div style={{ padding: '14px 18px', background: 'rgba(255, 255, 255, 0.03)', border: '1px solid rgba(255, 255, 255, 0.1)', borderRadius: '12px', marginBottom: '20px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px', flexWrap: 'wrap', gap: '10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '1.2em' }}>💬</span>
                  <strong style={{ color: '#ffffff', fontSize: '1.05em' }}>Twitch Stream Commands Hub</strong>
                  <span style={{ fontSize: '0.8em', padding: '3px 10px', borderRadius: '6px', background: twitchIrcStatus === 'connected' ? 'rgba(34,197,94,0.2)' : 'rgba(239,68,68,0.2)', color: twitchIrcStatus === 'connected' ? '#22c55e' : '#ef4444', border: twitchIrcStatus === 'connected' ? '1px solid rgba(34,197,94,0.4)' : '1px solid rgba(239,68,68,0.4)', fontWeight: 'bold' }}>
                    {twitchIrcStatus === 'connected' ? `🟢 Connected to #${settings.twitchUsername}` : '🔴 Twitch Chat Not Connected'}
                  </span>
                </div>

                {/* Command Filter Tabs */}
                <div style={{ display: 'flex', gap: '6px', background: 'rgba(0,0,0,0.4)', padding: '4px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.08)' }}>
                  <button
                    type="button"
                    onClick={() => setCommandSubTab('all')}
                    style={{
                      padding: '5px 12px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '0.82em',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      background: commandSubTab === 'all' ? 'rgba(255,255,255,0.18)' : 'transparent',
                      color: commandSubTab === 'all' ? '#ffffff' : '#94a3b8',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    🌐 All Commands
                  </button>
                  <button
                    type="button"
                    onClick={() => setCommandSubTab('clip')}
                    style={{
                      padding: '5px 12px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '0.82em',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      background: commandSubTab === 'clip' ? 'rgba(0,210,255,0.25)' : 'transparent',
                      color: commandSubTab === 'clip' ? '#00d2ff' : '#94a3b8',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    🎬 !clip
                  </button>
                  <button
                    type="button"
                    onClick={() => setCommandSubTab('pic')}
                    style={{
                      padding: '5px 12px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '0.82em',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      background: commandSubTab === 'pic' ? 'rgba(83,252,25,0.25)' : 'transparent',
                      color: commandSubTab === 'pic' ? '#53FC19' : '#94a3b8',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    📸 !pic
                  </button>
                  <button
                    type="button"
                    onClick={() => setCommandSubTab('so')}
                    style={{
                      padding: '5px 12px',
                      borderRadius: '6px',
                      border: 'none',
                      fontSize: '0.82em',
                      fontWeight: 'bold',
                      cursor: 'pointer',
                      background: commandSubTab === 'so' ? 'rgba(145,70,255,0.25)' : 'transparent',
                      color: commandSubTab === 'so' ? '#d8b4fe' : '#94a3b8',
                      transition: 'all 0.15s ease'
                    }}
                  >
                    📣 !so
                  </button>
                </div>
              </div>

              {/* Safe Relocation Banner for !start / !end */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', background: 'rgba(0,0,0,0.25)', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)', flexWrap: 'wrap', gap: '8px', fontSize: '0.82em' }}>
                <span style={{ color: '#94a3b8' }}>
                  💡 Stream start/end (<code>!start</code> / <code>!end</code>), SRT refresh (<code>!ref</code>), and OBS auto-switching are managed on the dedicated <strong style={{ color: '#53FC19' }}>Low Bitrate Switcher</strong> page.
                </span>
                <a
                  href="/low-bitrate"
                  style={{ color: '#53FC19', textDecoration: 'none', fontWeight: 'bold', display: 'inline-flex', alignItems: 'center', gap: '4px', background: 'rgba(83, 252, 25, 0.12)', padding: '3px 10px', borderRadius: '6px', border: '1px solid rgba(83, 252, 25, 0.3)' }}
                >
                  Go to Switcher Studio →
                </a>
              </div>

              {!settings.twitchUsername && (
                <div style={{ marginTop: '12px', paddingTop: '10px', borderTop: '1px solid rgba(255, 255, 255, 0.1)' }}>
                  <label style={{ fontSize: '0.8em', color: '#d8b4fe', display: 'block', marginBottom: '4px' }}>
                    Twitch Channel Username (or log in with Twitch at top of dashboard):
                  </label>
                  <input
                    type="text"
                    className="text-input"
                    placeholder="e.g. your_twitch_username"
                    value={settings.twitchUsername || ''}
                    onChange={(e) => handleSettingsChange({ twitchUsername: e.target.value.trim().toLowerCase() })}
                    style={{ width: '100%', fontFamily: 'monospace', fontSize: '0.9em', padding: '8px 12px' }}
                  />
                </div>
              )}
            </div>

            {/* ======================================================== */}
            {/* SUB-PANEL 1: 🎬 !clip (Stream Video Clips & Titles)      */}
            {/* ======================================================== */}
            {(commandSubTab === 'all' || commandSubTab === 'clip') && (
              <div style={{
                background: 'rgba(0, 210, 255, 0.04)',
                border: '1px solid rgba(0, 210, 255, 0.25)',
                borderRadius: '12px',
                padding: '20px',
                marginBottom: '20px',
                boxShadow: '0 4px 20px rgba(0, 0, 0, 0.2)'
              }}>
                {/* Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '1.4em' }}>🎬</span>
                    <div>
                      <h3 style={{ margin: 0, fontSize: '1.15em', color: '#00d2ff', fontWeight: 'bold' }}>Stream Video Clips (!clip)</h3>
                      <div style={{ fontSize: '0.78em', opacity: 0.75, marginTop: '2px' }}>
                        Create Twitch Helix cloud clips or OBS replay buffer clips with Sery_Bot-style custom titles
                      </div>
                    </div>
                  </div>

                  <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', userSelect: 'none', background: 'rgba(0,0,0,0.3)', padding: '6px 14px', borderRadius: '8px', border: '1px solid rgba(0, 210, 255, 0.3)' }}>
                    <span style={{ fontSize: '0.85em', color: '#00d2ff', fontWeight: 'bold' }}>!clip Master Switch:</span>
                    <input
                      type="checkbox"
                      checked={settings.clipCommandEnabled ?? true}
                      onChange={(e) => handleSettingsChange({ clipCommandEnabled: e.target.checked })}
                      style={{ cursor: 'pointer', width: '16px', height: '16px', accentColor: '#00d2ff' }}
                    />
                    <span style={{ fontSize: '0.85em', color: (settings.clipCommandEnabled ?? true) ? '#00d2ff' : '#ef4444', fontWeight: 'bold' }}>
                      {(settings.clipCommandEnabled ?? true) ? 'ENABLED' : 'DISABLED'}
                    </span>
                  </label>
                </div>

                {/* Command Syntax Badges */}
                <div style={{ background: 'rgba(0, 0, 0, 0.25)', borderRadius: '8px', padding: '10px 14px', marginBottom: '16px', border: '1px solid rgba(0, 210, 255, 0.12)' }}>
                  <div style={{ fontSize: '0.75em', color: '#00d2ff', textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 'bold', marginBottom: '6px' }}>Supported Chat Syntax:</div>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <code style={{ background: 'rgba(0, 210, 255, 0.15)', color: '#00d2ff', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!clip [title]</code>
                    <code style={{ background: 'rgba(0, 210, 255, 0.15)', color: '#00d2ff', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!clip &lt;sec&gt; [title]</code>
                    <code style={{ background: 'rgba(0, 210, 255, 0.15)', color: '#00d2ff', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!clip30/45/60 [title]</code>
                    <code style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!replay</code>
                    <code style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!highlight</code>
                  </div>
                  <div style={{ fontSize: '0.78em', opacity: 0.75, marginTop: '6px' }}>
                    Example: <code style={{ color: '#00d2ff' }}>!clip bird stolen</code> or <code style={{ color: '#00d2ff' }}>!clip 45 epic shot</code> — custom title is automatically embedded into Twitch and Discord!
                  </div>
                </div>

                {/* Engine Selector */}
                <div style={{ marginBottom: '16px' }}>
                  <label className="input-label" style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#00d2ff', marginBottom: '8px', display: 'block' }}>
                    🎥 Clip Generation Engine
                  </label>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: '10px' }}>
                    <label style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '10px',
                      padding: '12px 14px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      background: (settings.clipSourceMode ?? 'twitch') === 'twitch' ? 'rgba(145, 70, 255, 0.2)' : 'rgba(255, 255, 255, 0.03)',
                      border: `1px solid ${(settings.clipSourceMode ?? 'twitch') === 'twitch' ? '#9146FF' : 'rgba(255, 255, 255, 0.1)'}`
                    }}>
                      <input
                        type="radio"
                        name="clipSourceMode_main"
                        checked={(settings.clipSourceMode ?? 'twitch') === 'twitch'}
                        onChange={() => handleSettingsChange({ clipSourceMode: 'twitch' })}
                        style={{ marginTop: '3px', accentColor: '#9146FF' }}
                      />
                      <div>
                        <strong style={{ color: '#fff', fontSize: '0.9em', display: 'block' }}>🟣 Twitch Cloud Clip (Zero PC Storage)</strong>
                        <span style={{ fontSize: '0.78em', opacity: 0.75 }}>
                          Recommended! Saves clip directly to Twitch servers & posts playable video embed to Discord. No files on your PC.
                        </span>
                      </div>
                    </label>

                    <label style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '10px',
                      padding: '12px 14px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      background: settings.clipSourceMode === 'obs' ? 'rgba(0, 210, 255, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                      border: `1px solid ${settings.clipSourceMode === 'obs' ? '#00d2ff' : 'rgba(255, 255, 255, 0.1)'}`
                    }}>
                      <input
                        type="radio"
                        name="clipSourceMode_main"
                        checked={settings.clipSourceMode === 'obs'}
                        onChange={() => handleSettingsChange({ clipSourceMode: 'obs' })}
                        style={{ marginTop: '3px', accentColor: '#00d2ff' }}
                      />
                      <div>
                        <strong style={{ color: '#fff', fontSize: '0.9em', display: 'block' }}>🖥️ OBS Replay Buffer (Local PC)</strong>
                        <span style={{ fontSize: '0.78em', opacity: 0.75 }}>
                          Saves local MP4 video file to your PC and uploads via local clip bridge (<code>scripts/clip-bridge.js</code>).
                        </span>
                      </div>
                    </label>
                  </div>
                </div>

                {/* Grid Settings: Points, Cooldown, Duration */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '16px' }}>
                  {/* StreamElements Points */}
                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                      <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1' }}>StreamElements Points</label>
                      <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={settings.clipPointsEnabled ?? true}
                          onChange={(e) => handleSettingsChange({ clipPointsEnabled: e.target.checked })}
                          style={{ cursor: 'pointer', accentColor: '#00d2ff' }}
                        />
                        <span style={{ fontSize: '0.75em', color: (settings.clipPointsEnabled ?? true) ? '#00d2ff' : '#94a3b8', fontWeight: 'bold' }}>
                          {(settings.clipPointsEnabled ?? true) ? 'REQUIRED' : 'FREE'}
                        </span>
                      </label>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="0"
                        step="50"
                        disabled={settings.clipPointsEnabled === false}
                        value={settings.clipPointsCost ?? 300}
                        onChange={(e) => handleSettingsChange({ clipPointsCost: parseInt(e.target.value) || 0 })}
                        className="text-input"
                        style={{ width: '100%', padding: '6px 10px', fontSize: '0.9em', opacity: settings.clipPointsEnabled === false ? 0.45 : 1 }}
                      />
                      <span style={{ fontSize: '0.8em', color: '#94a3b8' }}>pts</span>
                    </div>
                  </div>

                  {/* Cooldown */}
                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '6px' }}>Cooldown Per Viewer</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="5"
                        max="3600"
                        step="15"
                        value={settings.clipCooldownSeconds ?? 180}
                        onChange={(e) => handleSettingsChange({ clipCooldownSeconds: parseInt(e.target.value) || 180 })}
                        className="text-input"
                        style={{ width: '100%', padding: '6px 10px', fontSize: '0.9em' }}
                      />
                      <span style={{ fontSize: '0.8em', color: '#94a3b8' }}>sec</span>
                    </div>
                  </div>

                  {/* Default Duration */}
                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '6px' }}>Default Clip Length</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="5"
                        max="60"
                        step="5"
                        value={settings.clipDefaultDuration ?? 60}
                        onChange={(e) => handleSettingsChange({ clipDefaultDuration: Math.max(5, Math.min(60, parseInt(e.target.value) || 60)) })}
                        className="text-input"
                        style={{ width: '100%', padding: '6px 10px', fontSize: '0.9em' }}
                      />
                      <span style={{ fontSize: '0.8em', color: '#94a3b8' }}>sec</span>
                    </div>
                  </div>

                  {/* Min / Max Clip Length */}
                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '6px' }}>Min / Max Length (sec)</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="5"
                        max="60"
                        step="5"
                        value={settings.clipMinDuration ?? 10}
                        onChange={(e) => handleSettingsChange({ clipMinDuration: Math.max(5, Math.min(60, parseInt(e.target.value) || 10)) })}
                        className="text-input"
                        title="Minimum clip length"
                        style={{ width: '50%', padding: '6px 8px', fontSize: '0.9em' }}
                      />
                      <span style={{ fontSize: '0.8em', color: '#94a3b8' }}>–</span>
                      <input
                        type="number"
                        min="10"
                        max="60"
                        step="5"
                        value={settings.clipMaxDuration ?? 60}
                        onChange={(e) => handleSettingsChange({ clipMaxDuration: Math.max(10, Math.min(60, parseInt(e.target.value) || 60)) })}
                        className="text-input"
                        title="Maximum clip length"
                        style={{ width: '50%', padding: '6px 8px', fontSize: '0.9em' }}
                      />
                    </div>
                  </div>
                </div>

                {/* Discord Auto-Post, Preview Mode, Viewer Custom Titles */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: '12px', marginBottom: '16px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={settings.clipDiscordEnabled ?? true}
                      onChange={(e) => handleSettingsChange({ clipDiscordEnabled: e.target.checked })}
                      style={{ width: '18px', height: '18px', accentColor: '#00d2ff', cursor: 'pointer' }}
                    />
                    <div>
                      <strong style={{ fontSize: '0.86em', display: 'block', color: '#fff' }}>📤 Auto-Post Clips to Discord</strong>
                      <span style={{ fontSize: '0.74em', opacity: 0.7 }}>Send created clips &amp; previews automatically to Discord</span>
                    </div>
                  </label>

                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', opacity: (settings.clipDiscordEnabled ?? true) ? 1 : 0.5 }}>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '6px' }}>🎥 Discord Preview Mode</label>
                    <select
                      value={settings.clipDiscordDeliveryMode || 'video_auto'}
                      disabled={settings.clipDiscordEnabled === false}
                      onChange={(e) => handleSettingsChange({ clipDiscordDeliveryMode: e.target.value as 'video_auto' | 'video_boosted' | 'embed_only' })}
                      className="text-input"
                      style={{ width: '100%', padding: '6px 10px', fontSize: '0.86em' }}
                    >
                      <option value="video_auto">Playable MP4 (Standard ≤10 MB + Thumb Fallback)</option>
                      <option value="video_boosted">Playable MP4 HD (Boosted Server ≤25 MB)</option>
                      <option value="embed_only">Fast 1080p Thumbnail Card (No MP4 Wait)</option>
                    </select>
                  </div>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={settings.clipAllowCustomTitle ?? true}
                      onChange={(e) => handleSettingsChange({ clipAllowCustomTitle: e.target.checked })}
                      style={{ width: '18px', height: '18px', accentColor: '#00d2ff', cursor: 'pointer' }}
                    />
                    <div>
                      <strong style={{ fontSize: '0.86em', display: 'block', color: '#fff' }}>✏️ Allow Viewer Custom Titles</strong>
                      <span style={{ fontSize: '0.74em', opacity: 0.7 }}>Let viewers set titles via <code>!clip &lt;title&gt;</code></span>
                    </div>
                  </label>
                </div>

                {/* Discord Webhook URL & Test */}
                <div style={{ marginBottom: '16px' }}>
                  <label className="input-label" style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#00d2ff' }}>
                    💬 Discord Clips Channel Webhook URL
                  </label>
                  <div style={{ display: 'flex', gap: '10px', marginTop: '6px', flexWrap: 'wrap' }}>
                    <input
                      type="password"
                      placeholder="https://discord.com/api/webhooks/... (leave empty to use Pic Webhook)"
                      className="text-input"
                      value={settings.discordClipWebhookUrl || ''}
                      onChange={(e) => handleSettingsChange({ discordClipWebhookUrl: e.target.value })}
                      style={{ flex: '1 1 320px', fontFamily: 'monospace', fontSize: '0.88em' }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleTestClipWebhook}
                      disabled={isTestingClipWebhook || (!settings.discordClipWebhookUrl && !settings.discordPicWebhookUrl)}
                      style={{
                        padding: '0 16px',
                        fontWeight: 'bold',
                        color: '#00d2ff',
                        borderColor: '#00d2ff',
                        cursor: (isTestingClipWebhook || (!settings.discordClipWebhookUrl && !settings.discordPicWebhookUrl)) ? 'not-allowed' : 'pointer'
                      }}
                    >
                      {isTestingClipWebhook ? '⏳ Testing...' : '🧪 Test Clip Webhook'}
                    </button>
                  </div>
                  {clipTestStatus && (
                    <div style={{
                      marginTop: '8px',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      fontSize: '0.82em',
                      background: clipTestStatus.success ? 'rgba(0, 210, 255, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                      border: `1px solid ${clipTestStatus.success ? 'rgba(0, 210, 255, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
                      color: clipTestStatus.success ? '#00d2ff' : '#ef4444'
                    }}>
                      {clipTestStatus.message}
                    </div>
                  )}
                </div>

                {/* Toast on Overlay & Chat Reply Template */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: '14px', alignItems: 'center' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={settings.clipShowOnOverlay ?? true}
                      onChange={(e) => handleSettingsChange({ clipShowOnOverlay: e.target.checked })}
                      style={{ width: '18px', height: '18px', accentColor: '#00d2ff', cursor: 'pointer' }}
                    />
                    <div>
                      <strong style={{ fontSize: '0.88em', display: 'block', color: '#fff' }}>✨ Show Clip Toast on Stream Overlay</strong>
                      <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Displays an animated on-screen notification card with clip title when created</span>
                    </div>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={settings.clipChatAlertEnabled ?? true}
                      onChange={(e) => handleSettingsChange({ clipChatAlertEnabled: e.target.checked })}
                      style={{ width: '18px', height: '18px', accentColor: '#00d2ff', cursor: 'pointer' }}
                    />
                    <div>
                      <strong style={{ fontSize: '0.88em', display: 'block', color: '#fff' }}>💬 Post Clip Link to Twitch Chat</strong>
                      <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Sends the clip creation announcement and twitch.tv link into Twitch chat</span>
                    </div>
                  </label>

                  <div>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '4px' }}>
                      Custom Chat Reply Template
                    </label>
                    <input
                      type="text"
                      placeholder="🎬 @{user} clipped: {title} {url}"
                      value={settings.clipCustomMessage || ''}
                      onChange={(e) => handleSettingsChange({ clipCustomMessage: e.target.value })}
                      className="text-input"
                      style={{ width: '100%', fontSize: '0.88em', fontFamily: 'monospace' }}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* ======================================================== */}
            {/* SUB-PANEL 2: 📸 !pic (Stream Snapshots & Discord)        */}
            {/* ======================================================== */}
            {(commandSubTab === 'all' || commandSubTab === 'pic') && (
              <div style={{
                background: 'rgba(83, 252, 25, 0.04)',
                border: '1px solid rgba(83, 252, 25, 0.25)',
                borderRadius: '12px',
                padding: '20px',
                marginBottom: '20px',
                boxShadow: '0 4px 20px rgba(0, 0, 0, 0.2)'
              }}>
                {/* Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '1.4em' }}>📸</span>
                    <div>
                      <h3 style={{ margin: 0, fontSize: '1.15em', color: '#53FC19', fontWeight: 'bold' }}>Stream Snapshots (!pic)</h3>
                      <div style={{ fontSize: '0.78em', opacity: 0.75, marginTop: '2px' }}>
                        Allows viewers to capture a live photo snapshot from your stream and post directly to Discord
                      </div>
                    </div>
                  </div>

                  <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', userSelect: 'none', background: 'rgba(0,0,0,0.3)', padding: '6px 14px', borderRadius: '8px', border: '1px solid rgba(83, 252, 25, 0.3)' }}>
                    <span style={{ fontSize: '0.85em', color: '#53FC19', fontWeight: 'bold' }}>!pic Master Switch:</span>
                    <input
                      type="checkbox"
                      checked={settings.picCommandEnabled ?? true}
                      onChange={(e) => handleSettingsChange({ picCommandEnabled: e.target.checked })}
                      style={{ cursor: 'pointer', width: '16px', height: '16px', accentColor: '#53FC19' }}
                    />
                    <span style={{ fontSize: '0.85em', color: (settings.picCommandEnabled ?? true) ? '#53FC19' : '#ef4444', fontWeight: 'bold' }}>
                      {(settings.picCommandEnabled ?? true) ? 'ENABLED' : 'DISABLED'}
                    </span>
                  </label>
                </div>

                {/* Command Syntax Badges */}
                <div style={{ background: 'rgba(0, 0, 0, 0.25)', borderRadius: '8px', padding: '10px 14px', marginBottom: '16px', border: '1px solid rgba(83, 252, 25, 0.12)' }}>
                  <div style={{ fontSize: '0.75em', color: '#53FC19', textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 'bold', marginBottom: '6px' }}>Supported Chat Syntax:</div>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <code style={{ background: 'rgba(83, 252, 25, 0.15)', color: '#53FC19', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!pic</code>
                    <code style={{ background: 'rgba(83, 252, 25, 0.15)', color: '#53FC19', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!picture</code>
                    <code style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!screenshot</code>
                    <code style={{ background: 'rgba(255, 255, 255, 0.08)', color: '#cbd5e1', padding: '3px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!snap</code>
                  </div>
                </div>

                {/* Grid Settings: Points, Cooldown */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '16px' }}>
                  {/* StreamElements Points */}
                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                      <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1' }}>StreamElements Points</label>
                      <label style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={settings.picPointsEnabled ?? true}
                          onChange={(e) => handleSettingsChange({ picPointsEnabled: e.target.checked })}
                          style={{ cursor: 'pointer', accentColor: '#53FC19' }}
                        />
                        <span style={{ fontSize: '0.75em', color: (settings.picPointsEnabled ?? true) ? '#53FC19' : '#94a3b8', fontWeight: 'bold' }}>
                          {(settings.picPointsEnabled ?? true) ? 'REQUIRED' : 'FREE'}
                        </span>
                      </label>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="0"
                        step="50"
                        disabled={settings.picPointsEnabled === false}
                        value={settings.picPointsCost ?? 200}
                        onChange={(e) => handleSettingsChange({ picPointsCost: parseInt(e.target.value) || 0 })}
                        className="text-input"
                        style={{ width: '100%', padding: '6px 10px', fontSize: '0.9em', opacity: settings.picPointsEnabled === false ? 0.45 : 1 }}
                      />
                      <span style={{ fontSize: '0.8em', color: '#94a3b8' }}>pts</span>
                    </div>
                  </div>

                  {/* Cooldown */}
                  <div style={{ background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '6px' }}>Cooldown Per Viewer</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <input
                        type="number"
                        min="5"
                        max="3600"
                        step="5"
                        value={settings.picCooldownSeconds ?? 15}
                        onChange={(e) => handleSettingsChange({ picCooldownSeconds: parseInt(e.target.value) || 15 })}
                        className="text-input"
                        style={{ width: '100%', padding: '6px 10px', fontSize: '0.9em' }}
                      />
                      <span style={{ fontSize: '0.8em', color: '#94a3b8' }}>sec</span>
                    </div>
                  </div>
                </div>

                {/* Discord Webhook URL & Test */}
                <div style={{ marginBottom: '16px' }}>
                  <label className="input-label" style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#53FC19' }}>
                    💬 Discord Pictures Channel Webhook URL
                  </label>
                  <div style={{ display: 'flex', gap: '10px', marginTop: '6px', flexWrap: 'wrap' }}>
                    <input
                      type="password"
                      placeholder="https://discord.com/api/webhooks/..."
                      className="text-input"
                      value={settings.discordPicWebhookUrl || ''}
                      onChange={(e) => handleSettingsChange({ discordPicWebhookUrl: e.target.value })}
                      style={{ flex: '1 1 320px', fontFamily: 'monospace', fontSize: '0.88em' }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleTestPicWebhook}
                      disabled={isTestingPicWebhook || !settings.discordPicWebhookUrl}
                      style={{
                        padding: '0 16px',
                        fontWeight: 'bold',
                        color: '#53FC19',
                        borderColor: '#53FC19',
                        cursor: (isTestingPicWebhook || !settings.discordPicWebhookUrl) ? 'not-allowed' : 'pointer'
                      }}
                    >
                      {isTestingPicWebhook ? '⏳ Testing...' : '🧪 Test Pic Webhook'}
                    </button>
                  </div>
                  {picTestStatus && (
                    <div style={{
                      marginTop: '8px',
                      padding: '8px 12px',
                      borderRadius: '6px',
                      fontSize: '0.82em',
                      background: picTestStatus.success ? 'rgba(83, 252, 25, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                      border: `1px solid ${picTestStatus.success ? 'rgba(83, 252, 25, 0.4)' : 'rgba(239, 68, 68, 0.4)'}`,
                      color: picTestStatus.success ? '#53FC19' : '#ef4444'
                    }}>
                      {picTestStatus.message}
                    </div>
                  )}
                </div>

                {/* Toast on Overlay & Chat Reply Template */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))', gap: '14px', alignItems: 'center' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={settings.picShowOnOverlay ?? true}
                      onChange={(e) => handleSettingsChange({ picShowOnOverlay: e.target.checked })}
                      style={{ width: '18px', height: '18px', accentColor: '#53FC19', cursor: 'pointer' }}
                    />
                    <div>
                      <strong style={{ fontSize: '0.88em', display: 'block', color: '#fff' }}>✨ Show Snapshot Toast on Stream Overlay</strong>
                      <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Displays a camera shutter animation card on screen when !pic is triggered</span>
                    </div>
                  </label>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(255, 255, 255, 0.03)', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={settings.picChatAlertEnabled ?? true}
                      onChange={(e) => handleSettingsChange({ picChatAlertEnabled: e.target.checked })}
                      style={{ width: '18px', height: '18px', accentColor: '#53FC19', cursor: 'pointer' }}
                    />
                    <div>
                      <strong style={{ fontSize: '0.88em', display: 'block', color: '#fff' }}>💬 Post Snapshot Message to Twitch Chat</strong>
                      <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Sends the snapshot confirmation message into Twitch chat when triggered</span>
                    </div>
                  </label>

                  <div>
                    <label style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#cbd5e1', display: 'block', marginBottom: '4px' }}>
                      Custom Chat Reply Template
                    </label>
                    <input
                      type="text"
                      placeholder="📸 @{user} snapped a picture! Check Discord!"
                      value={settings.picCustomMessage || ''}
                      onChange={(e) => handleSettingsChange({ picCustomMessage: e.target.value })}
                      className="text-input"
                      style={{ width: '100%', fontSize: '0.88em', fontFamily: 'monospace' }}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* ======================================================== */}
            {/* SUB-PANEL 3: 📣 !so (Collab Streamer Shoutouts)          */}
            {/* ======================================================== */}
            {(commandSubTab === 'all' || commandSubTab === 'so') && (
              <div style={{
                background: 'rgba(145, 70, 255, 0.04)',
                border: '1px solid rgba(145, 70, 255, 0.25)',
                borderRadius: '12px',
                padding: '20px',
                marginBottom: '10px',
                boxShadow: '0 4px 20px rgba(0, 0, 0, 0.2)'
              }}>
                {/* Header */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '1.4em' }}>📣</span>
                    <div>
                      <h3 style={{ margin: 0, fontSize: '1.15em', color: '#d8b4fe', fontWeight: 'bold' }}>Collab Shoutouts (!so &amp; !shoutout)</h3>
                      <div style={{ fontSize: '0.78em', opacity: 0.75, marginTop: '2px' }}>
                        Promote fellow streamers with an animated profile card and Twitch chat announcement
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <code style={{ background: 'rgba(145, 70, 255, 0.15)', color: '#d8b4fe', padding: '4px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!so &lt;user&gt;</code>
                    <code style={{ background: 'rgba(145, 70, 255, 0.15)', color: '#d8b4fe', padding: '4px 8px', borderRadius: '6px', fontSize: '0.85em' }}>!shoutout &lt;user&gt;</code>
                  </div>
                </div>

                {/* Active Shoutout Banner */}
                {(() => {
                  const shoutout = settings.shoutout;
                  if (!shoutout || !shoutout.active) return null;
                  const shoutoutDuration = shoutout.durationSeconds || settings.shoutoutDuration || 15;
                  const triggeredAt = shoutout.triggeredAt || 0;
                  const isExpired = !triggeredAt || (timeTick - triggeredAt) > (shoutoutDuration * 1000);
                  if (isExpired) return null;

                  return (
                    <div style={{ padding: '14px 18px', background: 'rgba(83, 252, 25, 0.12)', border: '1px solid rgba(83, 252, 25, 0.4)', borderRadius: '10px', marginBottom: '16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                        {shoutout.avatarUrl ? (
                          <img src={shoutout.avatarUrl} alt={shoutout.displayName} style={{ width: '44px', height: '44px', borderRadius: '50%', border: '2px solid #53FC19', objectFit: 'cover' }} />
                        ) : (
                          <div style={{ width: '44px', height: '44px', borderRadius: '50%', background: '#9146FF', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '1.2em' }}>🟣</div>
                        )}
                        <div>
                          <div style={{ fontSize: '0.75em', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#53FC19', fontWeight: 'bold' }}>⚡ Active Shoutout On Stream</div>
                          <div style={{ fontSize: '1.1em', fontWeight: 'bold', color: '#ffffff' }}>@{shoutout.displayName}</div>
                          {shoutout.gameName && (
                            <div style={{ fontSize: '0.8em', opacity: 0.8 }}>Playing <span style={{ color: '#d8b4fe' }}>{shoutout.gameName}</span></div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small"
                        style={{ padding: '8px 14px', background: 'rgba(239, 68, 68, 0.2)', border: '1px solid #ef4444', color: '#ef4444', fontWeight: 'bold' }}
                        onClick={handleClearShoutout}
                      >
                        🚫 Hide Shoutout
                      </button>
                    </div>
                  );
                })()}

                {/* Manual Shoutout Trigger Controls */}
                <div className="setting-group" style={{ marginBottom: '16px' }}>
                  <label className="input-label" style={{ fontSize: '0.88em', fontWeight: 'bold', color: '#d8b4fe' }}>Twitch Username to Shoutout</label>
                  <div style={{ display: 'flex', gap: '10px', marginTop: '6px', flexWrap: 'wrap' }}>
                    <input
                      type="text"
                      placeholder="e.g. xQc, Pokimane, KaiCenat..."
                      className="text-input"
                      value={shoutoutUsername}
                      onChange={(e) => setShoutoutUsername(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') handleTriggerShoutout(); }}
                      style={{ flex: '1 1 200px', fontFamily: 'monospace', fontSize: '0.95em' }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={isTriggeringShoutout}
                      onClick={() => handleTriggerShoutout()}
                      style={{ background: '#9146FF', color: 'white', padding: '0 20px', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '8px' }}
                    >
                      {isTriggeringShoutout ? 'Fetching...' : '📣 Shoutout'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleTestChatAnnouncement}
                      style={{ padding: '0 16px', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '6px' }}
                      title="Post a test announcement message to your Twitch chat"
                    >
                      🧪 Test Chat Response
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginBottom: '16px' }}>
                  {/* Custom Subtitle Message */}
                  <div style={{ flex: '1 1 220px' }}>
                    <label className="input-label" style={{ fontSize: '0.85em', opacity: 0.85 }}>Custom Card Label / Message</label>
                    <input
                      type="text"
                      placeholder="e.g. Collab Streamer or Check them out!"
                      className="text-input"
                      value={shoutoutMessage}
                      onChange={(e) => setShoutoutMessage(e.target.value)}
                      style={{ width: '100%', marginTop: '4px' }}
                    />
                  </div>

                  {/* Display Duration Slider */}
                  <div style={{ flex: '1 1 180px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.85 }}>Display Duration</label>
                      <span style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#9146FF' }}>{settings.shoutoutDuration || 15}s</span>
                    </div>
                    <input
                      type="range"
                      min="5"
                      max="60"
                      step="5"
                      value={settings.shoutoutDuration || 15}
                      onChange={(e) => {
                        const dur = parseInt(e.target.value);
                        setShoutoutDuration(dur);
                        handleSettingsChange({ shoutoutDuration: dur });
                      }}
                      style={{ width: '100%', marginTop: '6px' }}
                    />
                  </div>
                </div>

                {/* Twitch Chat Announcement Template Input */}
                <div className="setting-group" style={{ marginBottom: '16px' }}>
                  <label className="input-label" style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#d8b4fe' }}>
                    💬 Twitch Chat Announcement Message Template
                  </label>
                  <div style={{ fontSize: '0.75em', opacity: 0.75, marginBottom: '6px', lineHeight: 1.4 }}>
                    Variables available: <code style={{ color: '#53FC19', background: 'rgba(0,0,0,0.4)', padding: '1px 5px', borderRadius: '4px' }}>{"{username}"}</code>, <code style={{ color: '#53FC19', background: 'rgba(0,0,0,0.4)', padding: '1px 5px', borderRadius: '4px' }}>{"{game}"}</code>, <code style={{ color: '#53FC19', background: 'rgba(0,0,0,0.4)', padding: '1px 5px', borderRadius: '4px' }}>{"{url}"}</code>
                  </div>
                  <input
                    type="text"
                    className="text-input"
                    value={settings.shoutoutAnnouncementTemplate ?? '📣 Shoutout to @{username} {game}at {url} !'}
                    onChange={(e) => handleSettingsChange({ shoutoutAnnouncementTemplate: e.target.value })}
                    placeholder="📣 Shoutout to @{username} {game}at {url} !"
                    style={{ width: '100%', fontFamily: 'monospace', fontSize: '0.9em' }}
                  />
                </div>

                {/* Scale & Position Controls */}
                <div className="setting-group" style={{ marginTop: '14px', borderTop: '1px solid rgba(145, 70, 255, 0.2)', paddingTop: '14px' }}>
                  <h4 style={{ fontSize: '0.95em', marginBottom: '10px', color: '#d8b4fe' }}>Alert Scale &amp; Position Nudge</h4>
                  <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(0,0,0,0.25)', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.06)' }}>
                    {/* Scale Control */}
                    <div style={{ flex: '1 1 180px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Alert Scale</label>
                        <span style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#9146FF' }}>
                          {Math.round((settings.shoutoutScale || 1.0) * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min="0.5"
                        max="2.0"
                        step="0.05"
                        value={settings.shoutoutScale || 1.0}
                        onChange={(e) => handleSettingsChange({ shoutoutScale: parseFloat(e.target.value) })}
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Position Controls (Nudge Buttons) */}
                    <div style={{ flex: '1 1 200px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8, display: 'block', marginBottom: '4px' }}>Position Nudge (Pixels)</label>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                        {/* Up Button */}
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ shoutoutY: (settings.shoutoutY || 0) + 10 })}
                        >
                          ▲
                        </button>

                        {/* Left, Reset, Right */}
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ shoutoutX: (settings.shoutoutX || 0) - 10 })}
                          >
                            ◀
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ shoutoutX: 0, shoutoutY: 0 })}
                          >
                            Reset
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ shoutoutX: (settings.shoutoutX || 0) + 10 })}
                          >
                            ▶
                          </button>
                        </div>

                        {/* Down Button */}
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ shoutoutY: (settings.shoutoutY || 0) - 10 })}
                        >
                          ▼
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Command Role Permissions */}
                <div className="setting-group" style={{ marginTop: '14px', borderTop: '1px solid rgba(145, 70, 255, 0.2)', paddingTop: '14px' }}>
                  <h4 style={{ fontSize: '0.95em', marginBottom: '6px', color: '#d8b4fe' }}>👥 Who Can Use !so / !shoutout in Chat?</h4>
                  <p style={{ fontSize: '0.8em', opacity: 0.7, marginBottom: '12px' }}>
                    Select which Twitch chat roles are allowed to trigger the collab shoutout command:
                  </p>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
                    {/* Broadcaster */}
                    <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px', border: '1px solid var(--border-color)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={settings.shoutoutPermBroadcaster ?? true}
                        onChange={(e) => handleSettingsChange({ shoutoutPermBroadcaster: e.target.checked })}
                        style={{ width: '16px', height: '16px', accentColor: '#9146FF' }}
                      />
                      <div>
                        <strong style={{ fontSize: '0.9em', display: 'block' }}>👑 Broadcaster</strong>
                        <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Channel Owner</span>
                      </div>
                    </label>

                    {/* Moderators */}
                    <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px', border: '1px solid var(--border-color)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={settings.shoutoutPermMods ?? true}
                        onChange={(e) => handleSettingsChange({ shoutoutPermMods: e.target.checked })}
                        style={{ width: '16px', height: '16px', accentColor: '#9146FF' }}
                      />
                      <div>
                        <strong style={{ fontSize: '0.9em', display: 'block' }}>🛡️ Moderators</strong>
                        <span style={{ fontSize: '0.75em', opacity: 0.7 }}>Channel Mods / Editors</span>
                      </div>
                    </label>

                    {/* VIPs */}
                    <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px', border: '1px solid var(--border-color)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={settings.shoutoutPermVips ?? false}
                        onChange={(e) => handleSettingsChange({ shoutoutPermVips: e.target.checked })}
                        style={{ width: '16px', height: '16px', accentColor: '#9146FF' }}
                      />
                      <div>
                        <strong style={{ fontSize: '0.9em', display: 'block' }}>💎 VIPs</strong>
                        <span style={{ fontSize: '0.75em', opacity: 0.7 }}>VIP Badge Holders</span>
                      </div>
                    </label>

                    {/* Everyone */}
                    <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px', border: '1px solid var(--border-color)', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={settings.shoutoutPermEveryone ?? false}
                        onChange={(e) => handleSettingsChange({ shoutoutPermEveryone: e.target.checked })}
                        style={{ width: '16px', height: '16px', accentColor: '#9146FF' }}
                      />
                      <div>
                        <strong style={{ fontSize: '0.9em', display: 'block' }}>🌐 Everyone</strong>
                        <span style={{ fontSize: '0.75em', opacity: 0.7 }}>All Viewers &amp; Chatters</span>
                      </div>
                    </label>
                  </div>
                </div>
              </div>
            )}
          </CollapsibleSection>


          {/* Bitrate Section */}
          <CollapsibleSection
            id="bitrate"
            title="Bitrate & Network"
            icon="📡"
            hidden={!isSectionVisible('bitrate')}
            isCollapsed={isSectionCollapsed('bitrate')}
            onToggle={() => toggleSection('bitrate')}
          >

            <div className="setting-group">
              <label className="group-label">Bitrate Display</label>
              <RadioGroup
                value={settings.bitrateDisplay || 'auto'}
                onChange={(value) => handleSettingsChange({ bitrateDisplay: value as DisplayMode })}
                options={[
                  { value: 'always', label: 'Always Show', icon: '👁️' },
                  { value: 'auto', label: 'Auto', icon: '📡', description: 'Shows when bitrate > 0' },
                  { value: 'hidden', label: 'Hidden', icon: '🚫' }
                ]}
              />
            </div>

            <div className="setting-group">
              <label className="group-label">Bitrate Position</label>
              <RadioGroup
                value={settings.bitrateAnchor || 'location'}
                onChange={(value) => handleSettingsChange({ bitrateAnchor: value as 'time' | 'location' })}
                options={[
                  { value: 'location', label: 'With Location', icon: '📍', description: 'Attaches to the location/weather overlay' },
                  { value: 'time', label: 'With Time', icon: '🕒', description: 'Attaches to the time/date overlay' }
                ]}
              />
            </div>

            <div className="setting-group">
              <div style={{ marginTop: '12px', marginBottom: '12px' }}>
              <label className="group-label">Low Bitrate Text Style / Font</label>
              <RadioGroup
                value={settings.lowBitrateAlertFont || 'default'}
                onChange={(value) => handleSettingsChange({ lowBitrateAlertFont: value as any })}
                options={[
                  { value: 'disabled', label: 'Disabled', icon: '❌', description: 'Do not show text popup' },
                  { value: 'basic', label: 'Basic Text', icon: '📝', description: 'Simple white text, no background' },
                  { value: 'default', label: 'Default Pill', icon: '💊', description: 'Bold red/yellow warning pill' },
                  { value: 'neon', label: 'Neon Cyberpunk', icon: '💻', description: 'Glowy cyan cyberpunk theme' },
                  { value: 'retro', label: 'Retro Arcade', icon: '🕹️', description: '1980s monospaced pixel style' },
                  { value: 'bold', label: 'Bold Striped', icon: '🚧', description: 'Heavy warning stripes style' },
                  { value: 'impact', label: 'Comic Impact', icon: '💥', description: 'Playful comic impact style' }
                ]}
              />
            </div>

              {/* Threshold Controls */}
              {settings.lowBitrateAlertFont !== 'disabled' && (
                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px', marginTop: '12px' }}>
                  {/* Low Threshold */}
                <div style={{ flex: 1, minWidth: '150px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                    <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Low Threshold</label>
                    <span style={{ fontSize: '0.85em' }}>{settings.lowBitrateThreshold ?? 1300} Kbps</span>
                  </div>
                  <input
                    type="range"
                    min="100"
                    max="10000"
                    step="100"
                    value={settings.lowBitrateThreshold ?? 1300}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      handleSettingsChange({ lowBitrateThreshold: val });
                    }}
                    style={{ width: '100%' }}
                  />
                </div>

                {/* Critical Threshold */}
                <div style={{ flex: 1, minWidth: '150px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                    <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Critical Threshold</label>
                    <span style={{ fontSize: '0.85em' }}>{settings.criticalBitrateThreshold ?? 900} Kbps</span>
                  </div>
                  <input
                    type="range"
                    min="100"
                    max="10000"
                    step="100"
                    value={settings.criticalBitrateThreshold ?? 900}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10);
                      handleSettingsChange({ criticalBitrateThreshold: val });
                    }}
                    style={{ width: '100%' }}
                  />
                </div>
              </div>
            )}

            {/* Scale and Position Controls (only show when alert is enabled) */}
            {settings.lowBitrateAlertFont !== 'disabled' && (
              <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px', marginTop: '12px' }}>
                  {/* Scale Control */}
                  <div style={{ flex: 1, minWidth: '150px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Scale</label>
                      <span style={{ fontSize: '0.85em' }}>{Math.round((settings.lowBitrateAlertScale || 1) * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min="0.1"
                      max="2.0"
                      step="0.1"
                      value={settings.lowBitrateAlertScale || 1}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value);
                        handleSettingsChange({ lowBitrateAlertScale: val });
                      }}
                      style={{ width: '100%' }}
                    />
                  </div>

                  {/* Position Controls (D-Pad) */}
                  <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                    <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>Position ({settings.lowBitrateAlertX || 0}, {settings.lowBitrateAlertY || 0})</label>

                    {/* Up Button */}
                    <button
                      className="btn btn-secondary btn-small"
                      style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                      onClick={() => {
                        handleSettingsChange({ lowBitrateAlertY: (settings.lowBitrateAlertY || 0) + 10 });
                      }}
                    >
                      ▲
                    </button>

                    {/* Left, Reset, Right */}
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => {
                          handleSettingsChange({ lowBitrateAlertX: (settings.lowBitrateAlertX || 0) - 10 });
                        }}
                      >
                        ◀
                      </button>
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                        onClick={() => {
                          handleSettingsChange({ lowBitrateAlertX: 0, lowBitrateAlertY: 0, lowBitrateAlertScale: 1 });
                        }}
                      >
                        Reset
                      </button>
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => {
                          handleSettingsChange({ lowBitrateAlertX: (settings.lowBitrateAlertX || 0) + 10 });
                        }}
                      >
                        ▶
                      </button>
                    </div>

                    {/* Down Button */}
                    <button
                      className="btn btn-secondary btn-small"
                      style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                      onClick={() => {
                        handleSettingsChange({ lowBitrateAlertY: (settings.lowBitrateAlertY || 0) - 10 });
                      }}
                    >
                      ▼
                    </button>
                  </div>
                </div>
              )}

              <p className="setting-description" style={{ marginTop: '12px', fontSize: '0.9em', opacity: 0.8 }}>
                Requires the Belabox Publisher Key to be set in the Bitrate section.
              </p>
            </div>
          </CollapsibleSection>

          {/* To-Do List & Sub Challenges Section */}
          <CollapsibleSection
            id="todo"
            title="To-Do List & Sub Challenges"
            icon="✅"
            hidden={!isSectionVisible('todo')}
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showTodoList ?? false}
                  onChange={(e) => handleSettingsChange({ showTodoList: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Show on overlay</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('todo')}
            onToggle={() => toggleSection('todo')}
          >
            {(() => {
              const allTodos = settings.todos || [];
              const liveDailySubs = getEffectiveDailySubs(settings);
              const liveTotalSubs = settings.totalSubCurrent || 0;
              const sortedTodos = sortTodosForDisplay(allTodos, settings);
              const metChallengesCount = allTodos.filter((t) => getTodoSubProgress(t, settings).status === 'do_challenge').length;
              const pendingTasksCount = allTodos.filter((t) => !t.completed).length;

              const handleAddTodo = () => {
                const text = newTodoText.trim();
                if (!text) return;

                if (newTodoType === 'sub_challenge') {
                  const subTarget = Math.max(1, parseInt(newTodoSubGoal, 10) || 10);
                  const newTodo: TodoItem = {
                    id: Date.now().toString(),
                    text,
                    completed: false,
                    type: 'sub_challenge',
                    subGoal: subTarget,
                    subSource: newTodoSubSource,
                    current: 0,
                    ...(newTodoSubSource === 'challenge' ? { subBaseline: liveTotalSubs } : {}),
                  };
                  handleSettingsChange({ todos: [...allTodos, newTodo] });
                  setNewTodoText('');
                  return;
                }

                const goalVal = newTodoGoal ? parseInt(newTodoGoal, 10) : undefined;
                const newTodo: TodoItem = {
                  id: Date.now().toString(),
                  text,
                  completed: false,
                  type: 'task',
                  ...(goalVal && goalVal > 0 ? { current: 0, goal: goalVal } : {}),
                };
                handleSettingsChange({ todos: [...allTodos, newTodo] });
                setNewTodoText('');
                setNewTodoGoal('');
              };

              const startEditingTodo = (todo: TodoItem) => {
                setEditingTodoId(todo.id);
                setEditingTodoText(todo.text);
                setEditingTodoType(todo.type === 'sub_challenge' ? 'sub_challenge' : 'task');
                setEditingTodoGoal(todo.goal && todo.goal > 0 ? String(todo.goal) : '');
                setEditingTodoSubGoal(todo.subGoal && todo.subGoal > 0 ? String(todo.subGoal) : '10');
                setEditingTodoSubSource(
                  todo.subSource === 'total' ? 'total' : todo.subSource === 'daily' ? 'daily' : 'challenge'
                );
              };

              const saveEditingTodo = () => {
                if (!editingTodoId) return;
                const trimmed = editingTodoText.trim();
                if (!trimmed) {
                  setEditingTodoId(null);
                  return;
                }

                const updatedTodos = allTodos.map((t) => {
                  if (t.id !== editingTodoId) return t;
                  if (editingTodoType === 'sub_challenge') {
                    const parsedSub = Math.max(1, parseInt(editingTodoSubGoal, 10) || 10);
                    const sourceChanged = t.subSource !== editingTodoSubSource;
                    return {
                      id: t.id,
                      text: trimmed,
                      completed: t.completed,
                      hidden: t.hidden,
                      type: 'sub_challenge' as const,
                      subGoal: parsedSub,
                      subSource: editingTodoSubSource,
                      current: sourceChanged ? 0 : (t.current ?? 0),
                      ...(editingTodoSubSource === 'challenge'
                        ? { subBaseline: sourceChanged || typeof t.subBaseline !== 'number' ? liveTotalSubs : t.subBaseline }
                        : (!sourceChanged && typeof t.subBaseline === 'number' ? { subBaseline: t.subBaseline } : {})),
                    };
                  }
                  const parsedGoal = editingTodoGoal ? parseInt(editingTodoGoal, 10) : undefined;
                  return {
                    id: t.id,
                    text: trimmed,
                    completed: t.completed,
                    hidden: t.hidden,
                    type: 'task' as const,
                    ...(parsedGoal && parsedGoal > 0
                      ? { goal: parsedGoal, current: Math.min(t.current ?? 0, parsedGoal) }
                      : {}),
                  };
                });

                handleSettingsChange({ todos: updatedTodos });
                setEditingTodoId(null);
              };

              return (
                <>
                  {/* Live Sub Progress Banner */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', marginBottom: '14px', padding: '10px 14px', borderRadius: '8px', background: 'rgba(145, 70, 255, 0.1)', border: '1px solid rgba(145, 70, 255, 0.3)' }}>
                    <span style={{ fontSize: '0.82em', fontWeight: 'bold', color: '#c4b5fd', marginRight: '4px' }}>🔔 Live Sub Counters:</span>
                    <span style={{ fontSize: '0.82em', background: 'rgba(0,0,0,0.35)', padding: '3px 9px', borderRadius: '999px', color: '#fff', fontWeight: 700 }}>
                      Daily Subs: <span style={{ color: '#a855f7' }}>{liveDailySubs}</span>
                    </span>
                    <span style={{ fontSize: '0.82em', background: 'rgba(0,0,0,0.35)', padding: '3px 9px', borderRadius: '999px', color: '#fff', fontWeight: 700 }}>
                      Total Subs: <span style={{ color: '#c084fc' }}>{liveTotalSubs}</span>
                    </span>
                    {metChallengesCount > 0 && (
                      <span style={{ fontSize: '0.82em', background: 'rgba(245, 158, 11, 0.22)', border: '1px solid rgba(251, 191, 36, 0.6)', padding: '3px 9px', borderRadius: '999px', color: '#fcd34d', fontWeight: 800 }}>
                        🔥 {metChallengesCount} Challenge{metChallengesCount > 1 ? 's' : ''} Ready!
                      </span>
                    )}
                  </div>

                  {/* Header, Background & Layout Settings */}
                  <div className="setting-group">
                    <label className="group-label">List Header / Title (Optional)</label>
                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <input
                        type="text"
                        placeholder="Leave blank for no title (e.g. TO-DO & CHALLENGES)"
                        value={settings.todoTitle || ''}
                        onChange={(e) => handleSettingsChange({ todoTitle: e.target.value })}
                        className="text-input"
                        style={{ flex: '1 1 240px' }}
                      />
                      <label className="checkbox-label" style={{ margin: 0, padding: '8px 12px', background: 'rgba(255,255,255,0.04)', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.08)' }}>
                        <input
                          type="checkbox"
                          checked={settings.todoShowBackground ?? true}
                          onChange={(e) => handleSettingsChange({ todoShowBackground: e.target.checked })}
                          className="checkbox-input"
                        />
                        <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Card Background</span>
                      </label>
                    </div>

                    <div style={{ marginTop: '10px', padding: '10px 14px', background: 'rgba(255, 255, 255, 0.03)', border: '1px solid rgba(255, 255, 255, 0.08)', borderRadius: '8px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', alignItems: 'center' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.85, fontWeight: 'bold' }}>Header Text Scale Size</label>
                        <span style={{ fontSize: '0.85em', fontWeight: 'bold', color: '#53FC19' }}>
                          {Math.round((settings.todoTitleScale || 1.0) * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min="0.5"
                        max="2.5"
                        step="0.05"
                        value={settings.todoTitleScale || 1.0}
                        onChange={(e) => handleSettingsChange({ todoTitleScale: parseFloat(e.target.value) })}
                        className="slider"
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Customizable Sub Badge Text on Overlay */}
                    <div style={{ marginTop: '10px', padding: '10px 14px', background: 'rgba(145, 70, 255, 0.06)', border: '1px solid rgba(145, 70, 255, 0.22)', borderRadius: '8px' }}>
                      <label style={{ display: 'block', fontSize: '0.84em', fontWeight: 'bold', color: '#c4b5fd', marginBottom: '8px' }}>
                        Overlay Sub Badge Text (shown next to counter, e.g. 0/10 DAILY SUBS)
                      </label>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px' }}>
                        <div>
                          <span style={{ display: 'block', fontSize: '0.75em', opacity: 0.75, marginBottom: '4px' }}>New Subs (From 0) Text</span>
                          <input
                            type="text"
                            placeholder="SUBS"
                            value={settings.todoChallengeSubsLabel ?? 'SUBS'}
                            onChange={(e) => handleSettingsChange({ todoChallengeSubsLabel: e.target.value })}
                            className="text-input"
                            style={{ width: '100%', padding: '6px 10px', fontSize: '0.85em' }}
                          />
                        </div>
                        <div>
                          <span style={{ display: 'block', fontSize: '0.75em', opacity: 0.75, marginBottom: '4px' }}>Daily Subs Badge Text</span>
                          <input
                            type="text"
                            placeholder="DAILY SUBS"
                            value={settings.todoDailySubsLabel ?? 'DAILY SUBS'}
                            onChange={(e) => handleSettingsChange({ todoDailySubsLabel: e.target.value })}
                            className="text-input"
                            style={{ width: '100%', padding: '6px 10px', fontSize: '0.85em' }}
                          />
                        </div>
                        <div>
                          <span style={{ display: 'block', fontSize: '0.75em', opacity: 0.75, marginBottom: '4px' }}>Total Subs Badge Text</span>
                          <input
                            type="text"
                            placeholder="TOTAL SUBS"
                            value={settings.todoTotalSubsLabel ?? 'TOTAL SUBS'}
                            onChange={(e) => handleSettingsChange({ todoTotalSubsLabel: e.target.value })}
                            className="text-input"
                            style={{ width: '100%', padding: '6px 10px', fontSize: '0.85em' }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="setting-group">
                    <label className="group-label">Overlay Position</label>
                    <RadioGroup
                      value={settings.todoListPosition || 'left'}
                      onChange={(value) => handleSettingsChange({ todoListPosition: value as 'left' | 'right' })}
                      options={[
                        { value: 'left', label: 'Top Left', icon: '⬅️', description: 'Below time overlay' },
                        { value: 'right', label: 'Top Right', icon: '➡️', description: 'Below location overlay' }
                      ]}
                    />
                  </div>

                  {/* Scale & Position Controls */}
                  <div className="setting-group">
                    <label className="group-label">Scale &amp; Position Fine-Tuning</label>
                    <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', padding: '14px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                      <div style={{ flex: 1, minWidth: '150px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                          <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Scale</label>
                          <span style={{ fontSize: '0.85em', fontWeight: 'bold' }}>{Math.round((settings.todoScale || 1) * 100)}%</span>
                        </div>
                        <input
                          type="range"
                          min="0.5"
                          max="2.0"
                          step="0.05"
                          value={settings.todoScale || 1}
                          onChange={(e) => handleSettingsChange({ todoScale: parseFloat(e.target.value) })}
                          style={{ width: '100%' }}
                        />
                      </div>

                      <div style={{ flex: 1, minWidth: '180px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                        <label style={{ fontSize: '0.85em', opacity: 0.8, marginBottom: '2px' }}>
                          Position Offset ({settings.todoX || 0}, {settings.todoY || 0})
                        </label>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ todoY: (settings.todoY || 0) + 10 })}
                        >▲</button>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ todoX: (settings.todoX || 0) - 10 })}
                          >◀</button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 8px', fontSize: '0.7em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ todoX: 0, todoY: 0, todoScale: 1 })}
                          >Reset</button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                            onClick={() => handleSettingsChange({ todoX: (settings.todoX || 0) + 10 })}
                          >▶</button>
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 10px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ todoY: (settings.todoY || 0) - 10 })}
                        >▼</button>
                      </div>
                    </div>
                  </div>

                  {/* Add To-Do Task or Sub-Goal Challenge */}
                  <div className="setting-group" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', padding: '14px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '10px' }}>
                      <div className="todo-mode-tabs">
                        <button
                          type="button"
                          className={`todo-mode-tab ${newTodoType === 'task' ? 'active-task' : ''}`}
                          onClick={() => setNewTodoType('task')}
                        >
                          📋 Regular To-Do Task
                        </button>
                        <button
                          type="button"
                          className={`todo-mode-tab ${newTodoType === 'sub_challenge' ? 'active-challenge' : ''}`}
                          onClick={() => setNewTodoType('sub_challenge')}
                        >
                          🔔 Sub Goal → Challenge
                        </button>
                      </div>
                      <span style={{ fontSize: '0.76em', opacity: 0.72 }}>
                        {newTodoType === 'sub_challenge'
                          ? 'Auto-tracks live Twitch subs and lights up "DO CHALLENGE" once the goal is met'
                          : 'Simple checklist item (optional manual counter)'}
                      </span>
                    </div>

                    <div className="todo-input-group" style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: 0 }}>
                      <input
                        type="text"
                        placeholder={newTodoType === 'sub_challenge'
                          ? 'Challenge when sub goal is met (e.g. Walk backwards to Central Park)...'
                          : 'Add a to-do task (e.g. Grab pizza, Visit Times Square)...'}
                        value={newTodoText}
                        onChange={(e) => setNewTodoText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleAddTodo();
                        }}
                        className="todo-input"
                        style={{ flex: '1 1 240px' }}
                      />

                      {newTodoType === 'sub_challenge' ? (
                        <>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <input
                              type="number"
                              min="1"
                              value={newTodoSubGoal}
                              onChange={(e) => setNewTodoSubGoal(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleAddTodo();
                              }}
                              title="Sub goal threshold"
                              className="todo-input"
                              style={{ width: '78px', textAlign: 'center', padding: '8px' }}
                            />
                            <select
                              value={newTodoSubSource}
                              onChange={(e) => setNewTodoSubSource(e.target.value as 'challenge' | 'daily' | 'total')}
                              className="todo-input"
                              style={{ width: 'auto', padding: '8px 10px' }}
                            >
                              <option value="challenge">New Subs (Starts at 0)</option>
                              <option value="daily">Daily Subs</option>
                              <option value="total">Total Subs</option>
                            </select>
                          </div>
                        </>
                      ) : (
                        <input
                          type="number"
                          placeholder="Count goal (opt.)"
                          min="1"
                          value={newTodoGoal}
                          onChange={(e) => setNewTodoGoal(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleAddTodo();
                          }}
                          className="todo-input"
                          style={{ width: '135px' }}
                        />
                      )}

                      <button
                        type="button"
                        className="btn btn-primary btn-small"
                        onClick={handleAddTodo}
                        disabled={!newTodoText.trim()}
                        style={{
                          background: newTodoType === 'sub_challenge' ? '#9146ff' : undefined,
                          borderColor: newTodoType === 'sub_challenge' ? '#a855f7' : undefined,
                        }}
                      >
                        {newTodoType === 'sub_challenge' ? '+ Add Challenge' : '+ Add Task'}
                      </button>
                    </div>
                  </div>

                  {/* Items List */}
                  {allTodos.length > 0 && (
                    <div className="setting-group" style={{ marginBottom: 0 }}>
                      <div className="todo-list-actions" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                        <span style={{ fontSize: '0.82em', opacity: 0.75 }}>
                          Showing {allTodos.filter((t) => !t.hidden).length} of {allTodos.length} on overlay • {pendingTasksCount} unfinished
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          onClick={() => {
                            if (confirm('Are you sure you want to delete all tasks & challenges?')) {
                              handleSettingsChange({ todos: [] });
                            }
                          }}
                        >
                          🗑️ Delete All
                        </button>
                      </div>

                      <div className="todo-list">
                        {sortedTodos.map((todo) => {
                          const progress = getTodoSubProgress(todo, settings);
                          const isEditing = editingTodoId === todo.id;
                          const rowStateClass = todo.hidden
                            ? 'item-hidden'
                            : progress.status === 'do_challenge'
                              ? 'challenge-met'
                              : progress.status === 'waiting_subs'
                                ? 'challenge-waiting'
                                : '';

                          return (
                            <div key={todo.id} className={`todo-item-admin ${rowStateClass}`}>
                              {isEditing ? (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' }}>
                                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                                    <div className="todo-mode-tabs">
                                      <button
                                        type="button"
                                        className={`todo-mode-tab ${editingTodoType === 'task' ? 'active-task' : ''}`}
                                        onClick={() => setEditingTodoType('task')}
                                      >
                                        📋 Task
                                      </button>
                                      <button
                                        type="button"
                                        className={`todo-mode-tab ${editingTodoType === 'sub_challenge' ? 'active-challenge' : ''}`}
                                        onClick={() => setEditingTodoType('sub_challenge')}
                                      >
                                        🔔 Sub Challenge
                                      </button>
                                    </div>
                                    <input
                                      type="text"
                                      value={editingTodoText}
                                      onChange={(e) => setEditingTodoText(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter') saveEditingTodo();
                                        else if (e.key === 'Escape') setEditingTodoId(null);
                                      }}
                                      className="todo-edit-input"
                                      style={{ flex: '1 1 200px' }}
                                      autoFocus
                                    />
                                  </div>
                                  <div style={{ display: 'flex', gap: '8px', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}>
                                    {editingTodoType === 'sub_challenge' ? (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                        <span style={{ fontSize: '0.8em', opacity: 0.75 }}>Goal:</span>
                                        <input
                                          type="number"
                                          min="1"
                                          value={editingTodoSubGoal}
                                          onChange={(e) => setEditingTodoSubGoal(e.target.value)}
                                          className="todo-edit-input"
                                          style={{ width: '76px', flex: 'none', textAlign: 'center' }}
                                        />
                                        <select
                                          value={editingTodoSubSource}
                                          onChange={(e) => setEditingTodoSubSource(e.target.value as 'challenge' | 'daily' | 'total')}
                                          className="todo-edit-input"
                                          style={{ width: 'auto', flex: 'none' }}
                                        >
                                          <option value="challenge">New Subs (Starts at 0)</option>
                                          <option value="daily">Daily Subs</option>
                                          <option value="total">Total Subs</option>
                                        </select>
                                      </div>
                                    ) : (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                        <span style={{ fontSize: '0.8em', opacity: 0.75 }}>Counter Goal (opt.):</span>
                                        <input
                                          type="number"
                                          min="1"
                                          placeholder="None"
                                          value={editingTodoGoal}
                                          onChange={(e) => setEditingTodoGoal(e.target.value)}
                                          className="todo-edit-input"
                                          style={{ width: '90px', flex: 'none' }}
                                        />
                                      </div>
                                    )}
                                    <div style={{ display: 'flex', gap: '6px' }}>
                                      <button type="button" className="btn btn-secondary btn-small" style={{ padding: '4px 10px' }} onClick={() => setEditingTodoId(null)}>
                                        Cancel
                                      </button>
                                      <button type="button" className="btn btn-primary btn-small" style={{ padding: '4px 12px' }} onClick={saveEditingTodo}>
                                        Save
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              ) : (
                                <>
                                  <label className="todo-checkbox-label">
                                    <input
                                      type="checkbox"
                                      checked={todo.completed}
                                      onChange={() => {
                                        const updatedTodos = allTodos.map((t) => {
                                          if (t.id !== todo.id) return t;
                                          const nextCompleted = !t.completed;
                                          const updated = { ...t, completed: nextCompleted };
                                          if (t.type !== 'sub_challenge' && t.goal !== undefined && t.goal > 0) {
                                            updated.current = nextCompleted ? t.goal : 0;
                                          }
                                          return updated;
                                        });
                                        handleSettingsChange({ todos: updatedTodos });
                                      }}
                                      className="todo-checkbox"
                                    />
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', flex: 1 }}>
                                      <span className={`todo-text-admin ${todo.completed ? 'completed' : ''}`}>
                                        {todo.text}
                                        {!progress.isSubChallenge && todo.goal !== undefined && todo.goal > 0 && (
                                          <span style={{ fontSize: '0.85em', opacity: 0.75, marginLeft: '6px', fontWeight: 'bold' }}>
                                            ({todo.current ?? 0}/{todo.goal})
                                          </span>
                                        )}
                                      </span>
                                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                                        {progress.status === 'do_challenge' && (
                                          <span style={{ fontSize: '0.75em', background: 'linear-gradient(90deg, #d97706, #ea580c)', border: '1px solid rgba(253, 224, 71, 0.75)', color: '#ffffff', textShadow: '0 1px 2px rgba(0,0,0,0.85)', padding: '2px 8px', borderRadius: '999px', fontWeight: 800 }}>
                                            🔥 GOAL MET ({progress.subCurrent}/{progress.subTarget} {progress.subLabel}) — DO CHALLENGE!
                                          </span>
                                        )}
                                        {progress.status === 'waiting_subs' && (
                                          <span style={{ fontSize: '0.75em', background: 'rgba(145, 70, 255, 0.25)', border: '1px solid rgba(168, 85, 247, 0.5)', color: '#d8b4fe', padding: '2px 8px', borderRadius: '999px', fontWeight: 700 }}>
                                            🔔 {progress.subCurrent}/{progress.subTarget} {progress.subLabel}
                                          </span>
                                        )}
                                        {progress.isSubChallenge && todo.completed && (
                                          <span style={{ fontSize: '0.75em', background: 'rgba(34, 197, 94, 0.2)', color: '#86efac', padding: '2px 8px', borderRadius: '999px', fontWeight: 700 }}>
                                            ✅ Challenge Completed ({progress.subTarget} {progress.subLabel})
                                          </span>
                                        )}
                                        {progress.isSubChallenge && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.preventDefault();
                                              e.stopPropagation();
                                              const nextSource: 'challenge' | 'daily' | 'total' =
                                                progress.subSource === 'challenge'
                                                  ? 'daily'
                                                  : progress.subSource === 'daily'
                                                    ? 'total'
                                                    : 'challenge';
                                              const updatedTodos = allTodos.map((t) => {
                                                if (t.id !== todo.id) return t;
                                                if (nextSource === 'challenge') {
                                                  return { ...t, subSource: nextSource, current: 0, subBaseline: liveTotalSubs };
                                                }
                                                const nextItem = { ...t, subSource: nextSource };
                                                delete nextItem.subBaseline;
                                                return nextItem;
                                              });
                                              handleSettingsChange({ todos: updatedTodos });
                                            }}
                                            title="Click to cycle between New Subs (Starts at 0), Daily Subs, and Total Subs"
                                            style={{
                                              fontSize: '0.72em',
                                              background: 'rgba(255, 255, 255, 0.08)',
                                              border: '1px solid rgba(255, 255, 255, 0.18)',
                                              color: '#e5e7eb',
                                              padding: '2px 7px',
                                              borderRadius: '999px',
                                              cursor: 'pointer',
                                              fontWeight: 600,
                                            }}
                                          >
                                            ⇄ Mode: {progress.subSource === 'challenge' ? 'New Subs (From 0)' : progress.subSource === 'daily' ? 'Daily Subs' : 'Total Subs'}
                                          </button>
                                        )}
                                        {todo.hidden && (
                                          <span style={{ fontSize: '0.75em', background: 'rgba(239, 68, 68, 0.2)', color: '#f87171', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>
                                            Hidden
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  </label>

                                  <div className="todo-actions">
                                    {progress.isSubChallenge && (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginRight: '6px' }}>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-small"
                                          style={{ padding: '2px 8px', minWidth: '24px', fontSize: '0.85em' }}
                                          onClick={() => {
                                            const baseVal = progress.subSource === 'daily' ? liveDailySubs : liveTotalSubs;
                                            const newCurrent = Math.max(0, progress.subCurrent - 1);
                                            const updatedTodos = allTodos.map((t) =>
                                              t.id === todo.id ? { ...t, current: newCurrent, subBaseline: baseVal } : t
                                            );
                                            handleSettingsChange({ todos: updatedTodos });
                                          }}
                                          title="Decrease challenge subs by 1"
                                        >-</button>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-small"
                                          style={{ padding: '2px 8px', minWidth: '24px', fontSize: '0.85em' }}
                                          onClick={() => {
                                            const baseVal = progress.subSource === 'daily' ? liveDailySubs : liveTotalSubs;
                                            const newCurrent = progress.subCurrent + 1;
                                            const updatedTodos = allTodos.map((t) =>
                                              t.id === todo.id ? { ...t, current: newCurrent, subBaseline: baseVal } : t
                                            );
                                            handleSettingsChange({ todos: updatedTodos });
                                          }}
                                          title="Increase challenge subs by 1"
                                        >+</button>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-small"
                                          style={{ padding: '2px 7px', fontSize: '0.75em', opacity: 0.85 }}
                                          onClick={() => {
                                            const baseVal = progress.subSource === 'daily' ? liveDailySubs : liveTotalSubs;
                                            const updatedTodos = allTodos.map((t) =>
                                              t.id === todo.id ? { ...t, current: 0, subBaseline: baseVal, completed: false } : t
                                            );
                                            handleSettingsChange({ todos: updatedTodos });
                                          }}
                                          title="Reset challenge subs to 0"
                                        >0↺</button>
                                      </div>
                                    )}
                                    {!progress.isSubChallenge && todo.goal !== undefined && todo.goal > 0 && (
                                      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginRight: '6px' }}>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-small"
                                          style={{ padding: '2px 8px', minWidth: '24px', fontSize: '0.85em' }}
                                          onClick={() => {
                                            const updatedTodos = allTodos.map((t) => {
                                              if (t.id !== todo.id) return t;
                                              const newCurrent = Math.max(0, (t.current ?? 0) - 1);
                                              return { ...t, current: newCurrent, completed: newCurrent >= t.goal! };
                                            });
                                            handleSettingsChange({ todos: updatedTodos });
                                          }}
                                          title="Decrease"
                                        >-</button>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-small"
                                          style={{ padding: '2px 8px', minWidth: '24px', fontSize: '0.85em' }}
                                          onClick={() => {
                                            const updatedTodos = allTodos.map((t) => {
                                              if (t.id !== todo.id) return t;
                                              const newCurrent = Math.min(t.goal!, (t.current ?? 0) + 1);
                                              return { ...t, current: newCurrent, completed: newCurrent >= t.goal! };
                                            });
                                            handleSettingsChange({ todos: updatedTodos });
                                          }}
                                          title="Increase"
                                        >+</button>
                                      </div>
                                    )}
                                    <button
                                      type="button"
                                      className={`todo-visibility-btn ${todo.hidden ? 'hidden-item' : ''}`}
                                      onClick={() => {
                                        const updatedTodos = allTodos.map((t) =>
                                          t.id === todo.id ? { ...t, hidden: !t.hidden } : t
                                        );
                                        handleSettingsChange({ todos: updatedTodos });
                                      }}
                                      title={todo.hidden ? 'Show on overlay' : 'Hide from overlay'}
                                      aria-label={todo.hidden ? 'Show on overlay' : 'Hide from overlay'}
                                    >
                                      {todo.hidden ? '🚫' : '👁️'}
                                    </button>
                                    <button
                                      type="button"
                                      className="todo-edit-btn"
                                      onClick={() => startEditingTodo(todo)}
                                      aria-label="Edit item"
                                      title="Edit task or sub goal"
                                    >
                                      ✏️
                                    </button>
                                    <button
                                      type="button"
                                      className="todo-delete-btn"
                                      onClick={() => {
                                        handleSettingsChange({ todos: allTodos.filter((t) => t.id !== todo.id) });
                                      }}
                                      aria-label="Delete item"
                                    >
                                      ✕
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
          </CollapsibleSection>

          {/* Social Media Rotator Section */}
          <CollapsibleSection
            id="socials"
            title="Social Media Rotator"
            icon="📲"
            hidden={!isSectionVisible('socials')}
            headerRight={
              <label className="checkbox-label" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={settings.showSocials ?? false}
                  onChange={(e) => handleSettingsChange({ showSocials: e.target.checked })}
                  className="checkbox-input"
                />
                <span className="checkbox-text" style={{ fontSize: '0.85em' }}>Enable</span>
              </label>
            }
            isCollapsed={isSectionCollapsed('socials')}
            onToggle={() => toggleSection('socials')}
          >

            {settings.showSocials && (
              <>
                {/* Social Channels */}
                <div className="setting-group" style={{ background: 'rgba(255,255,255,0.03)', padding: '16px', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
                  <label className="group-label" style={{ marginBottom: '12px' }}>Global Social Username</label>
                  <input
                    type="text"
                    placeholder="Enter your username (e.g. NICKLEE)"
                    value={settings.socialName || ''}
                    onChange={(e) => handleSettingsChange({ socialName: e.target.value })}
                    style={{ width: '100%', padding: '12px', borderRadius: '6px', border: '1px solid var(--border-color)', background: 'rgba(255,255,255,0.05)', color: '#fff', marginBottom: '20px', fontSize: '1.1em' }}
                  />

                  <label className="group-label" style={{ marginBottom: '12px' }}>Enable Platforms</label>
                  
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '12px' }}>
                    {/* Kick */}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={settings.socialKickEnabled ?? false}
                        onChange={(e) => handleSettingsChange({ socialKickEnabled: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">Kick</span>
                    </label>

                    {/* Twitch */}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={settings.socialTwitchEnabled ?? false}
                        onChange={(e) => handleSettingsChange({ socialTwitchEnabled: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">Twitch</span>
                    </label>

                    {/* YouTube */}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={settings.socialYoutubeEnabled ?? false}
                        onChange={(e) => handleSettingsChange({ socialYoutubeEnabled: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">YouTube</span>
                    </label>

                    {/* Instagram */}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={settings.socialInstagramEnabled ?? false}
                        onChange={(e) => handleSettingsChange({ socialInstagramEnabled: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">Instagram</span>
                    </label>

                    {/* TikTok */}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={settings.socialTiktokEnabled ?? false}
                        onChange={(e) => handleSettingsChange({ socialTiktokEnabled: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">TikTok</span>
                    </label>

                    {/* X / Twitter */}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={settings.socialXEnabled ?? false}
                        onChange={(e) => handleSettingsChange({ socialXEnabled: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">X / Twitter</span>
                    </label>
                  </div>
                </div>
                {/* Text Theme / Style */}
                <div className="setting-group" style={{ marginTop: '16px' }}>
                  <label className="group-label">Rotator Style Theme</label>
                  <RadioGroup
                    value={settings.socialTextTheme || 'default'}
                    onChange={(value) => handleSettingsChange({ socialTextTheme: value as any })}
                    options={[
                      { value: 'default', label: 'Default', icon: '📝', description: 'Bold sans-serif warning pill styling' },
                      { value: 'neon', label: 'Neon Cyberpunk', icon: '💻', description: 'Glowy cyan cyberpunk theme' },
                      { value: 'retro', label: 'Retro Arcade', icon: '🕹️', description: '1980s monospaced double-bordered pixel style' },
                      { value: 'bold', label: 'Bold Striped', icon: '🚧', description: 'Heavy warning stripes style' },
                      { value: 'impact', label: 'Comic Impact', icon: '💥', description: 'Playful comic impact style' }
                    ]}
                  />
                </div>

                {/* Font Family */}
                <div className="setting-group" style={{ marginTop: '16px' }}>
                  <label className="group-label">Font Family</label>
                  <RadioGroup
                    value={settings.socialFontFamily || 'Impact'}
                    onChange={(value) => handleSettingsChange({ socialFontFamily: value as string })}
                    options={[
                      { value: 'Impact', label: 'Impact (Default Kick)', icon: 'Aa' },
                      { value: 'var(--font-anton)', label: 'Anton (Heavy Block)', icon: 'Aa' },
                      { value: 'var(--font-bebas)', label: 'Bebas Neue (Tall/Clean)', icon: 'Aa' },
                      { value: 'var(--font-oswald)', label: 'Oswald (Structured)', icon: 'Aa' },
                      { value: 'var(--font-russo)', label: 'Russo One (Tech/Wide)', icon: 'Aa' },
                      { value: 'var(--font-righteous)', label: 'Righteous (Modern/Round)', icon: 'Aa' },
                      { value: 'var(--font-marker)', label: 'Permanent Marker (Handwritten)', icon: 'Aa' },
                      { value: 'var(--font-bangers)', label: 'Bangers (Comic Book)', icon: 'Aa' }
                    ]}
                  />
                </div>

                {/* Position and Background */}
                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', marginTop: '16px' }}>
                  <div style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
                    <label className="group-label">Position</label>
                    <RadioGroup
                      value={settings.socialPosition || 'top-middle'}
                      onChange={(value) => handleSettingsChange({ socialPosition: value as any })}
                      options={[
                        { value: 'top-middle', label: 'Top Middle', icon: '⬆️' },
                        { value: 'bottom-middle', label: 'Bottom Middle', icon: '⬇️' }
                      ]}
                    />
                  </div>
                  <div className="setting-group" style={{ flex: 1, minWidth: '200px' }}>
                    <label className="group-label">Offset Position ({settings.socialX || 0}, {settings.socialY || 0})</label>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', padding: '12px', background: 'rgba(255,255,255,0.05)', borderRadius: '8px' }}>
                      {/* Up Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ socialY: (settings.socialY || 0) + 10 })}
                      >
                        ▲
                      </button>

                      <div style={{ display: 'flex', gap: '8px' }}>
                        {/* Left Button */}
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ socialX: (settings.socialX || 0) - 10 })}
                        >
                          ◀
                        </button>

                        {/* Reset Button */}
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 8px', fontSize: '0.8em', fontWeight: 'bold' }}
                          onClick={() => handleSettingsChange({ socialX: 0, socialY: 0 })}
                        >
                          Reset
                        </button>

                        {/* Right Button */}
                        <button
                          className="btn btn-secondary btn-small"
                          style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                          onClick={() => handleSettingsChange({ socialX: (settings.socialX || 0) + 10 })}
                        >
                          ▶
                        </button>
                      </div>

                      {/* Down Button */}
                      <button
                        className="btn btn-secondary btn-small"
                        style={{ padding: '2px 12px', fontSize: '1.2em', lineHeight: 1 }}
                        onClick={() => handleSettingsChange({ socialY: (settings.socialY || 0) - 10 })}
                      >
                        ▼
                      </button>
                    </div>
                  </div>
                  <div style={{ flex: 1, minWidth: '200px', display: 'flex', alignItems: 'center' }}>
                    <label className="checkbox-label" style={{ marginTop: '24px' }}>
                      <input
                        type="checkbox"
                        checked={settings.socialShowBackground ?? true}
                        onChange={(e) => handleSettingsChange({ socialShowBackground: e.target.checked })}
                        className="checkbox-input"
                      />
                      <span className="checkbox-text">Show Rotator Background Pill</span>
                    </label>
                  </div>
                </div>
                
                {/* Scale */}
                <div style={{ marginTop: '16px', maxWidth: '300px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <label style={{ fontSize: '0.85em', opacity: 0.8 }}>Scale</label>
                    <span style={{ fontSize: '0.85em' }}>{Math.round((settings.socialScale || 1) * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="0.5"
                    max="2"
                    step="0.1"
                    className="range-slider"
                    value={settings.socialScale || 1}
                    onChange={(e) => handleSettingsChange({ socialScale: parseFloat(e.target.value) })}
                    style={{ width: '100%' }}
                  />
                </div>
                {/* Animation Loop */}
                <div style={{ marginTop: '24px', paddingTop: '16px', borderTop: '1px solid var(--border-color)' }}>
                  <label className="checkbox-label" style={{ marginBottom: '12px' }}>
                    <input
                      type="checkbox"
                      checked={settings.socialLoopAnimation ?? false}
                      onChange={(e) => handleSettingsChange({ socialLoopAnimation: e.target.checked })}
                      className="checkbox-input"
                    />
                    <span className="checkbox-text">Enable Show/Hide Animation Loop</span>
                  </label>

                  {settings.socialLoopAnimation && (
                    <div style={{ display: 'flex', gap: '16px', marginTop: '12px' }}>
                      <div style={{ flex: 1 }}>
                        <label className="group-label" style={{ fontSize: '0.85em', opacity: 0.8 }}>Show Duration (mins)</label>
                        <input
                          type="number"
                          className="text-input"
                          min="1"
                          value={settings.socialLoopShowDuration ?? 15}
                          onChange={(e) => handleSettingsChange({ socialLoopShowDuration: Math.max(1, parseInt(e.target.value) || 15) })}
                          style={{ marginTop: '4px' }}
                        />
                      </div>
                      <div style={{ flex: 1 }}>
                        <label className="group-label" style={{ fontSize: '0.85em', opacity: 0.8 }}>Hide Duration (mins)</label>
                        <input
                          type="number"
                          className="text-input"
                          min="1"
                          value={settings.socialLoopHideDuration ?? 15}
                          onChange={(e) => handleSettingsChange({ socialLoopHideDuration: Math.max(1, parseInt(e.target.value) || 15) })}
                          style={{ marginTop: '4px' }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </CollapsibleSection>

          {/* URL List Section */}
          <CollapsibleSection
            id="urls"
            title="Custom Links & Embeds"
            icon="🔗"
            hidden={!isSectionVisible('urls')}
            isCollapsed={isSectionCollapsed('urls')}
            onToggle={() => toggleSection('urls')}
          >
            <div className="setting-group">
              <div className="url-input-group">
                <div className="url-input-col type-col">
                  <label className="input-label" style={{ fontSize: '0.8em' }}>Type</label>
                  <select
                    className="text-input"
                    value={urlTypeInput}
                    onChange={(e) => setUrlTypeInput(e.target.value as 'text' | 'embed')}
                    style={{ width: '100%' }}
                  >
                    <option value="text">Link (Text)</option>
                    <option value="embed">Embed (Browser Source)</option>
                  </select>
                </div>
                <div className="url-input-col res-col" style={{ flex: 1, minWidth: '110px' }}>
                  <label className="input-label" style={{ fontSize: '0.8em' }}>Resolution</label>
                  <select
                    className="text-input"
                    value={urlResolutionInput}
                    onChange={(e) => setUrlResolutionInput(e.target.value as '800x600' | '720p' | '1080p')}
                    style={{ width: '100%' }}
                  >
                    <option value="1080p">1080p (1920x1080)</option>
                    <option value="720p">720p (1280x720)</option>
                    <option value="800x600">800x600 (800x600)</option>
                  </select>
                </div>
                <div className="url-input-col label-col">
                  <label className="input-label" style={{ fontSize: '0.8em' }}>Label</label>
                  <input
                    type="text"
                    placeholder="e.g. Discord"
                    className="text-input"
                    value={urlLabelInput}
                    onChange={(e) => setUrlLabelInput(e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>
                <div className="url-input-col url-col">
                  <label className="input-label" style={{ fontSize: '0.8em' }}>URL</label>
                  <input
                    type="text"
                    placeholder="e.g. https://..."
                    className="text-input"
                    value={urlAddressInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setUrlAddressInput(val);
                      const lowerVal = val.toLowerCase();
                      if ((lowerVal.includes('widget') ||
                        lowerVal.includes('overlay') ||
                        lowerVal.includes('alert') ||
                        lowerVal.includes('embed')) &&
                        urlTypeInput === 'text') {
                        setUrlTypeInput('embed');
                      }
                    }}
                    style={{ width: '100%' }}
                  />
                </div>
                <button
                  className="btn btn-primary btn-small url-add-btn"
                  onClick={() => {
                    if (urlLabelInput.trim() && urlAddressInput.trim()) {
                      let finalUrl = urlAddressInput.trim();

                      if ((finalUrl.includes('youtube.com/watch') || finalUrl.includes('youtu.be/')) && !finalUrl.includes('/embed/')) {
                        const videoId = finalUrl.match(/(?:v=|youtu\.be\/)([\w-]+)/)?.[1];
                        if (videoId) {
                          finalUrl = `https://www.youtube.com/embed/${videoId}?autoplay=1`;
                          if (urlTypeInput === 'text') setUrlTypeInput('embed');
                        }
                      }

                      const newUrl: UrlItem = {
                        id: Date.now().toString(),
                        label: urlLabelInput.trim(),
                        url: finalUrl,
                        active: true,
                        type: urlTypeInput,
                        resolution: urlResolutionInput,
                        scale: 1,
                        x: 0,
                        y: 0
                      };
                      const updatedUrls = [...(settings.urls || []), newUrl];
                      handleSettingsChange({ urls: updatedUrls });
                      setUrlLabelInput('');
                      setUrlAddressInput('');
                      setUrlTypeInput('text');
                      setUrlResolutionInput('1080p');
                    }
                  }}
                  disabled={!urlLabelInput.trim() || !urlAddressInput.trim()}
                >
                  Add
                </button>
              </div>

              {settings.urls && settings.urls.length > 0 && (
                <div className="url-list">
                  {settings.urls.map((urlItem) => (
                    <div key={urlItem.id} className="url-item-card">
                      {editingUrlId === urlItem.id ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%', padding: '4px 0' }}>
                          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            <div style={{ flex: 1, minWidth: '120px' }}>
                              <label className="input-label" style={{ fontSize: '0.75em' }}>Label</label>
                              <input
                                type="text"
                                className="text-input"
                                value={editingUrlLabel}
                                onChange={(e) => setEditingUrlLabel(e.target.value)}
                                style={{ width: '100%', padding: '6px 8px', fontSize: '0.85em' }}
                              />
                            </div>
                            <div style={{ flex: 2, minWidth: '200px' }}>
                              <label className="input-label" style={{ fontSize: '0.75em' }}>URL</label>
                              <input
                                type="text"
                                className="text-input"
                                value={editingUrlAddress}
                                onChange={(e) => setEditingUrlAddress(e.target.value)}
                                style={{ width: '100%', padding: '6px 8px', fontSize: '0.85em' }}
                              />
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '4px' }}>
                            <button
                              className="btn btn-secondary btn-small"
                              onClick={() => setEditingUrlId(null)}
                              style={{ padding: '4px 12px', fontSize: '0.8em' }}
                            >
                              Cancel
                            </button>
                            <button
                              className="btn btn-primary btn-small"
                              onClick={() => {
                                if (editingUrlLabel.trim() && editingUrlAddress.trim()) {
                                  const updatedUrls = settings.urls!.map(u =>
                                    u.id === urlItem.id ? { ...u, label: editingUrlLabel.trim(), url: editingUrlAddress.trim() } : u
                                  );
                                  handleSettingsChange({ urls: updatedUrls });
                                  setEditingUrlId(null);
                                }
                              }}
                              disabled={!editingUrlLabel.trim() || !editingUrlAddress.trim()}
                              style={{ padding: '4px 12px', fontSize: '0.8em' }}
                            >
                              Save
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="url-item-header">
                          <div className="url-item-info">
                            <div className="url-item-title-row">
                              <label className="todo-checkbox-label" style={{ marginBottom: 0 }}>
                                <input
                                  type="checkbox"
                                  checked={urlItem.active}
                                  onChange={() => {
                                    const updatedUrls = settings.urls!.map(u =>
                                      u.id === urlItem.id ? { ...u, active: !u.active } : u
                                    );
                                    handleSettingsChange({ urls: updatedUrls });
                                  }}
                                  className="todo-checkbox"
                                />
                              </label>
                              <span className="url-item-label">{urlItem.label}</span>
                              <span className={`url-item-badge ${(urlItem.type || 'text') === 'embed' ? 'embed' : 'text'}`}>
                                {(urlItem.type || 'text') === 'embed' ? 'EMBED' : 'TEXT'}
                              </span>
                              <span style={{ fontSize: '0.7em', padding: '2px 6px', borderRadius: '4px', background: 'rgba(255,255,255,0.1)', color: '#94a3b8' }}>
                                {urlItem.resolution || '1080p'}
                              </span>
                            </div>
                            <span className="url-item-link-text">{urlItem.url}</span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <button
                              className="btn btn-secondary btn-small"
                              style={{ padding: '4px 8px', fontSize: '0.8em', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                              onClick={() => {
                                setEditingUrlId(urlItem.id);
                                setEditingUrlLabel(urlItem.label);
                                setEditingUrlAddress(urlItem.url);
                              }}
                              title="Edit Link"
                            >
                              ✏️ Edit
                            </button>
                            <button
                              className="todo-delete-btn"
                              onClick={() => {
                                const updatedUrls = settings.urls!.filter(u => u.id !== urlItem.id);
                                handleSettingsChange({ urls: updatedUrls });
                              }}
                              aria-label="Delete URL"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Controls for Resolution, Scale and Position */}
                      <div className="url-controls-container">
                        {/* Resolution Control */}
                        <div className="url-control-col">
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                            <label style={{ fontSize: '0.75em', opacity: 0.8 }}>Resolution</label>
                          </div>
                          <select
                            className="text-input"
                            value={urlItem.resolution || '1080p'}
                            onChange={(e) => {
                              const val = e.target.value as '800x600' | '720p' | '1080p';
                              const updatedUrls = settings.urls!.map(u =>
                                u.id === urlItem.id ? { ...u, resolution: val } : u
                              );
                              handleSettingsChange({ urls: updatedUrls });
                            }}
                            style={{ width: '100%', padding: '4px 8px', fontSize: '0.8em' }}
                          >
                            <option value="1080p">1080p (1920x1080)</option>
                            <option value="720p">720p (1280x720)</option>
                            <option value="800x600">800x600 (800x600)</option>
                          </select>
                        </div>

                        {/* Scale Control */}
                        <div className="url-control-col">
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                            <label style={{ fontSize: '0.75em', opacity: 0.8 }}>Scale</label>
                            <span style={{ fontSize: '0.75em', fontWeight: 'bold' }}>{Math.round((urlItem.scale || 1) * 100)}%</span>
                          </div>
                          <input
                            type="range"
                            min="0.1"
                            max="2.0"
                            step="0.1"
                            value={urlItem.scale || 1}
                            onChange={(e) => {
                              const val = parseFloat(e.target.value);
                              const updatedUrls = settings.urls!.map(u =>
                                u.id === urlItem.id ? { ...u, scale: val } : u
                              );
                              handleSettingsChange({ urls: updatedUrls });
                            }}
                            style={{ width: '100%' }}
                          />
                        </div>

                        {/* Position Controls (D-Pad) */}
                        <div className="url-control-col" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
                          <label style={{ fontSize: '0.75em', opacity: 0.8, marginBottom: '2px' }}>Position ({urlItem.x || 0}, {urlItem.y || 0})</label>

                          <button
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.1em', lineHeight: 1 }}
                            onClick={() => {
                              const updatedUrls = settings.urls!.map(u =>
                                u.id === urlItem.id ? { ...u, y: (u.y || 0) - 10 } : u
                              );
                              handleSettingsChange({ urls: updatedUrls });
                            }}
                            title="Move Up"
                          >
                            ⬆️
                          </button>

                          <div style={{ display: 'flex', gap: '8px' }}>
                            <button
                              className="btn btn-secondary btn-small"
                              style={{ padding: '2px 10px', fontSize: '1.1em', lineHeight: 1 }}
                              onClick={() => {
                                const updatedUrls = settings.urls!.map(u =>
                                  u.id === urlItem.id ? { ...u, x: (u.x || 0) - 10 } : u
                                );
                                handleSettingsChange({ urls: updatedUrls });
                              }}
                              title="Move Left"
                            >
                              ⬅️
                            </button>

                            <button
                              className="btn btn-secondary btn-small"
                              style={{ padding: '2px 10px', fontSize: '1.1em', lineHeight: 1 }}
                              onClick={() => {
                                const updatedUrls = settings.urls!.map(u =>
                                  u.id === urlItem.id ? { ...u, x: (u.x || 0) + 10 } : u
                                );
                                handleSettingsChange({ urls: updatedUrls });
                              }}
                              title="Move Right"
                            >
                              ➡️
                            </button>
                          </div>

                          <button
                            className="btn btn-secondary btn-small"
                            style={{ padding: '2px 10px', fontSize: '1.1em', lineHeight: 1 }}
                            onClick={() => {
                              const updatedUrls = settings.urls!.map(u =>
                                u.id === urlItem.id ? { ...u, y: (u.y || 0) + 10 } : u
                              );
                              handleSettingsChange({ urls: updatedUrls });
                            }}
                            title="Move Down"
                          >
                            ⬇️
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CollapsibleSection>

        </div>
        </AdminShell>
      </main>
    </div>
  );
} 
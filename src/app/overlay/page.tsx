"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useAnimatedValue } from '@/hooks/useAnimatedValue';
import dynamic from 'next/dynamic';
import { OverlaySettings, DEFAULT_OVERLAY_SETTINGS, ShoutoutData } from '@/types/settings';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { useRenderPerformance } from '@/lib/performance';
import { OverlayLogger } from '@/lib/logger';
import { celsiusToFahrenheit, kmhToMph, metersToFeet } from '@/utils/unit-conversions';
import { fetchTwitchSubPoints } from '@/utils/twitch-subs';
import { parseClipCommandInput } from '@/utils/twitch-clips';
import { getTodoSubProgress, sortTodosForDisplay, reconcileTodoBaselinesOnTotalDrop } from '@/utils/todo-challenges';
import { API_KEYS, TIMERS, SPEED_ANIMATION, ELEVATION_ANIMATION, BITRATE_ANIMATION, type RTIRLPayload } from '@/utils/overlay-constants';
import OBSWebSocket from 'obs-websocket-js';
import {
  safeObsStreamControl,
  safeObsStreamControlResult,
  safeObsRefreshCycle,
  safeObsFixFeed,
  getObsMediaFeedLiveStatus,
  takeObsScreenshot,
  triggerObsReplayBuffer,
  safeObsSwitchScene,
  findMatchingObsScene,
  evaluateStreamHealth,
  MIN_RTT_THRESHOLD_MS,
  createUnthrottledInterval,
  ensureOverlayBrowserSourcesPersistent,
  getObsSceneItems,
  toggleObsSceneItem,
  removeObsSceneItem,
  connectLocalObsWithFallback,
  withTempObsConnection,
  disconnectObsSafely,
  formatObsError
} from '@/lib/obs-helper';
import { runAutoObsBackupIfNeeded } from '@/lib/obs-backup';
import type { ObsTelemetryLogEntry, ObsSceneItemInfo } from '@/types/obs-telemetry';

// Extract constants for cleaner code
const {
  GPS_FRESHNESS_TIMEOUT,
  GPS_STALE_TIMEOUT,
  WEATHER_DATA_VALIDITY_TIMEOUT,
  LOCATION_DATA_VALIDITY_TIMEOUT,
  MINIMAP_FADE_DURATION,
  WALKING_PACE_THRESHOLD,
  SETTINGS_POLLING_INTERVAL,
  MINIMAP_STALENESS_CHECK_INTERVAL,
  MINIMAP_SPEED_GRACE_PERIOD,
  MINIMAP_GPS_STALE_GRACE_PERIOD,
  BITRATE_UPDATE_INTERVAL,
} = TIMERS;
import { distanceInMeters, calculateDistanceProgress } from '@/utils/location-utils';
import { fetchWeatherAndTimezoneFromOpenWeatherMap, fetchLocationFromLocationIQ, type SunriseSunsetData, type WeatherData } from '@/utils/api-utils';
import { fetchActiveIngestStats, getIngestConfigSummary, formatIngestLabel, type IngestProtocol } from '@/lib/ingest-stats';
import { buildWeatherWarnings } from '@/utils/weather-warnings';
import { formatLocation, formatCountryName, type LocationData } from '@/utils/location-utils';
import { getUrlDimensions, prepareEmbedIframeUrl, isSafeCustomUrl } from '@/utils/url-utils';
import { checkRateLimit } from '@/utils/rate-limiting';
import {
  createLocationWithCountryFallback,
  createWeatherFallback,
  createSunriseSunsetFallback,
  isNightTimeFallback
} from '@/utils/fallback-utils';

declare global {
  interface Window {
    RealtimeIRL?: {
      forPullKey: (key: string) => {
        addListener: (cb: (p: unknown) => void) => void;
      };
    };
  }
}

// MapLibreMinimap component - WebGL-based map rendering
const MapLibreMinimap = dynamic(() => import('@/components/MapLibreMinimap'), {
  ssr: false,
  loading: () => <div className="minimap-placeholder" />
});

const HeartRateMonitor = dynamic(() => import('@/components/HeartRateMonitor'), {
  ssr: false,
  loading: () => null
});

const CalorieTracker = dynamic(() => import('@/components/CalorieTracker').then(mod => mod.CalorieTracker), {
  ssr: false,
  loading: () => null
});

const CountdownTimer = dynamic(() => import('@/components/CountdownTimer').then(mod => mod.CountdownTimer), {
  ssr: false,
  loading: () => null
});

const DistanceTracker = dynamic(() => import('@/components/DistanceTracker').then(mod => mod.DistanceTracker), {
  ssr: false,
  loading: () => null
});

// Flag component - simple SVG only, hidden until loaded to prevent alt text flash
const LocationFlag = ({ countryCode }: { countryCode: string }) => {
  const [isLoaded, setIsLoaded] = useState(false);

  return (
    <span className="location-flag-inline">
      <img
        src={`https://flagcdn.com/${countryCode.toLowerCase()}.svg`}
        alt={`Country: ${countryCode}`}
        width={32}
        height={20}
        className="location-flag-small"
        style={{ opacity: isLoaded ? 1 : 0, transition: 'opacity 0.2s' }}
        onLoad={() => setIsLoaded(true)}
        onError={() => setIsLoaded(true)} // Show even on error to avoid alt text flash
      />
    </span>
  );
};

// Component for embedded URLs - Supports presets, safe URL check, and Twitch embed parent auto-injection
const EmbedUrl = ({ url }: { url: any }) => {
  const { width, height } = getUrlDimensions(url.resolution);
  const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
  const safeSrc = prepareEmbedIframeUrl(typeof url.url === 'string' ? url.url : '', hostname);

  if (!safeSrc) return null;

  return (
    <iframe
      src={safeSrc}
      style={{
        position: 'absolute',
        top: `${url.y || 0}px`,
        left: `${url.x || 0}px`,
        width: `${width}px`,
        height: `${height}px`,
        border: 'none',
        pointerEvents: 'none', // Allow click-through to underlying elements/game
        zIndex: 999,
        transform: `scale(${url.scale || 1})`,
        transformOrigin: 'top left',
        background: 'transparent'
      }}
      allow="autoplay; encrypted-media; fullscreen; picture-in-picture; clipboard-write; microphone; camera; display-capture; midi"
      // @ts-ignore
      allowtransparency="true"
      scrolling="no"
      sandbox="allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-presentation allow-same-origin allow-scripts"
      loading="eager"
      referrerPolicy="no-referrer-when-downgrade"
    />
  );
};

function OverlayPage() {
  useRenderPerformance('OverlayPage');

  // Version parameter is added server-side via middleware to prevent OBS caching
  // No client-side code needed - middleware handles it before the page loads

  // State
  const [timeDisplay, setTimeDisplay] = useState({ time: '', date: '' });
  const timeDisplayRef = useRef(timeDisplay);
  useEffect(() => {
    timeDisplayRef.current = timeDisplay;
  }, [timeDisplay]);

  const [location, setLocation] = useState<{
    primary: string;
    secondary?: string;
    countryCode?: string;
  } | null>(null);
  const locationRef = useRef(location);
  useEffect(() => {
    locationRef.current = location;
  }, [location]);

  const [weather, setWeather] = useState<WeatherData | null>(null);
  const weatherRef = useRef(weather);
  useEffect(() => {
    weatherRef.current = weather;
  }, [weather]);

  const [timezone, setTimezone] = useState<string | null>(null);
  const timezoneRef = useRef(timezone);
  useEffect(() => {
    timezoneRef.current = timezone;
  }, [timezone]);

  const [sunriseSunset, setSunriseSunset] = useState<SunriseSunsetData | null>(null);
  const [mapCoords, setMapCoords] = useState<[number, number] | null>(null);
  const [currentSpeed, setCurrentSpeed] = useState(0);
  const [currentAltitude, setCurrentAltitude] = useState<number | null>(null);
  const [settings, setSettings] = useState<OverlaySettings>(DEFAULT_OVERLAY_SETTINGS);
  const [minimapVisible, setMinimapVisible] = useState(false);
  const [minimapOpacity, setMinimapOpacity] = useState(0); // Initialize hidden, fade in when active
  const [hasIncompleteLocationData, setHasIncompleteLocationData] = useState(false); // Track if we have incomplete location data (country but no code)
  const [overlayVisible, setOverlayVisible] = useState(false); // Track if overlay should be visible (fade-in delay)
  const [isPreviewMode, setIsPreviewMode] = useState(false);
  const [isDemoPreview, setIsDemoPreview] = useState(false);
  const [mobileCanvasStyle, setMobileCanvasStyle] = useState<React.CSSProperties>({});
  const [currentBitrate, setCurrentBitrate] = useState<number | null>(null);
  const currentBitrateRef = useRef<number | null>(null);
  useEffect(() => {
    currentBitrateRef.current = currentBitrate;
  }, [currentBitrate]);
  const [currentRtt, setCurrentRtt] = useState<number | null>(null);
  const [activeIngestProtocol, setActiveIngestProtocol] = useState<IngestProtocol | null>(null);
  const activeIngestRef = useRef<{
    bitrateKbps: number | null;
    rttMs: number | null;
    protocol: IngestProtocol | null;
    quality?: number;
    activeLinks?: number;
  }>({ bitrateKbps: null, rttMs: null, protocol: null });

  // OBS WebSocket for Overlay
  const obsRef = useRef<OBSWebSocket | null>(null);
  const [obsConnected, setObsConnected] = useState(false);
  const [lastSwitchLog, setLastSwitchLog] = useState<string>('No action yet');
  const previousBitrateRef = useRef<number | null>(null);
  const lastBitrateStateRef = useRef<'live' | 'low' | 'offline' | null>(null);
  const startingCheckStartRef = useRef<number>(0);

  const [totalDistanceTracked, setTotalDistanceTracked] = useState(0); // In meters
  const [currentGpsCoords, setCurrentGpsCoords] = useState<[number, number] | null>(null);
  const hasAutoSetStartCoordsRef = useRef(false);
  const sessionStartCoordsRef = useRef<[number, number] | null>(null);
  const distanceProgressRef = useRef<{
    current: number;
    goal: number;
    pct: number;
    remaining: number;
    unit: 'mi' | 'km' | 'm';
    mode: 'manual' | 'destination';
    destinationName: string;
  }>({
    current: 0,
    goal: 0,
    pct: 0,
    remaining: 0,
    unit: 'mi',
    mode: 'manual',
    destinationName: '',
  });

  useEffect(() => {
    if (settings.startLat == null || settings.startLon == null) {
      sessionStartCoordsRef.current = null;
      hasAutoSetStartCoordsRef.current = false;
      if (
        currentGpsCoords &&
        settings.showDistanceTracker &&
        settings.distanceMode === 'destination' &&
        settings.autoSetStartOnGps !== false
      ) {
        const capturedLat = parseFloat(currentGpsCoords[0].toFixed(5));
        const capturedLon = parseFloat(currentGpsCoords[1].toFixed(5));
        sessionStartCoordsRef.current = [capturedLat, capturedLon];
        hasAutoSetStartCoordsRef.current = true;
        setSettings(prev => ({
          ...prev,
          startLat: capturedLat,
          startLon: capturedLon,
          distanceCurrent: 0,
        }));
        fetch('/api/save-settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { startLat: capturedLat, startLon: capturedLon, distanceCurrent: 0 } })
        }).catch(err => OverlayLogger.error('Failed to auto-set reset start coords:', err));
      }
      if (settings.distanceMode === 'destination') {
        setTotalDistanceTracked(0);
      }
    } else {
      // Server has startLat/startLon, sync sessionStartCoordsRef
      sessionStartCoordsRef.current = [settings.startLat, settings.startLon];
      hasAutoSetStartCoordsRef.current = true;
    }
  }, [
    settings.destinationLat,
    settings.destinationLon,
    settings.startLat,
    settings.startLon,
    settings.showDistanceTracker,
    settings.distanceMode,
    settings.autoSetStartOnGps,
  ]);

  const settingsLoadedRef = useRef(false); // Track if settings have been loaded from API (prevents logging initial default state change)
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  // Persistent storage keys
  const CACHED_STATE_KEY = 'overlay-cached-state';
  const DISTANCE_STORAGE_KEY = 'overlay-total-distance';
  const CALORIES_PER_KM = 62; // Average walking calories per km for 70kg person at 5km/h

  // Social media rotation state and logic
  const [socialVisible, setSocialVisible] = useState(true);

  useEffect(() => {
    if (settings.socialLoopAnimation) {
      const showDuration = (settings.socialLoopShowDuration || 15) * 60 * 1000;
      const hideDuration = (settings.socialLoopHideDuration || 15) * 60 * 1000;
      
      let timeoutId: NodeJS.Timeout;

      const runLoop = (isShowing: boolean) => {
        setSocialVisible(isShowing);
        timeoutId = setTimeout(() => {
          runLoop(!isShowing);
        }, isShowing ? showDuration : hideDuration);
      };

      runLoop(true);

      return () => clearTimeout(timeoutId);
    } else {
      setSocialVisible(true);
    }
  }, [settings.socialLoopAnimation, settings.socialLoopShowDuration, settings.socialLoopHideDuration]);
  // Donation toast notification state
  const [donationToast, setDonationToast] = useState<{
    username: string;
    amount: string;
    label: string;
    icon: string;
    phase: 'entering' | 'exiting';
  } | null>(null);
  const donationToastTimerRef = useRef<NodeJS.Timeout | null>(null);
  
  // Donation Goal auto-hide expiration timestamps and time tick for countdown
  const [goalExpiryTimestamps, setGoalExpiryTimestamps] = useState<Record<string, number>>({});
  const [timeTick, setTimeTick] = useState(Date.now());

  // Singleton socket ref — prevents duplicate connections when settings re-render
  const seSocketRef = useRef<any>(null);
  const seChannelIdRef = useRef<string | null>(null);
  // Always-current settings ref so the socket handler reads fresh values without reconnecting
  const seSettingsRef = useRef(settings);
  const lastCommandExecRef = useRef<Record<string, number>>({});
  const lastRaidAutoStopTimeRef = useRef<number>(0);
  const lastSubEventTimeRef = useRef<number>(0);
  const handleAutoStopStreamOnRaidRef = useRef<(targetUser?: string) => Promise<void>>(async () => {});
  useEffect(() => { seSettingsRef.current = settings; }, [settings]);

  // Pic snapshot overlay notification & auto-hide state
  const [isHidingForPic, setIsHidingForPic] = useState(false);
  const [picSnapshotToast, setPicSnapshotToast] = useState<{
    user: string;
    points: number;
    phase: 'entering' | 'exiting';
    flash: boolean;
  } | null>(null);
  const picToastTimerRef = useRef<NodeJS.Timeout | null>(null);

  const showPicToast = useCallback((username: string, points: number) => {
    if (picToastTimerRef.current) clearTimeout(picToastTimerRef.current);
    setPicSnapshotToast({ user: username, points, phase: 'entering', flash: true });

    setTimeout(() => {
      setPicSnapshotToast(prev => prev ? { ...prev, flash: false } : null);
    }, 350);

    picToastTimerRef.current = setTimeout(() => {
      setPicSnapshotToast(prev => prev ? { ...prev, phase: 'exiting' } : null);
      picToastTimerRef.current = setTimeout(() => setPicSnapshotToast(null), 400);
    }, 5000);
  }, []);

  // Clip stream toast notification state
  const [clipToast, setClipToast] = useState<{
    user: string;
    points: number;
    duration: number;
    title?: string;
    phase: 'entering' | 'exiting';
  } | null>(null);
  const clipToastTimerRef = useRef<NodeJS.Timeout | null>(null);

  const showClipToast = useCallback((username: string, points: number, duration: number, title?: string) => {
    if (clipToastTimerRef.current) clearTimeout(clipToastTimerRef.current);
    setClipToast({ user: username, points, duration, title, phase: 'entering' });

    clipToastTimerRef.current = setTimeout(() => {
      setClipToast(prev => prev ? { ...prev, phase: 'exiting' } : null);
      clipToastTimerRef.current = setTimeout(() => setClipToast(null), 400);
    }, 6000);
  }, []);

  // Shoutout auto-dismiss effect
  const [shoutoutExiting, setShoutoutExiting] = useState(false);

  useEffect(() => {
    if (settings.shoutout && settings.shoutout.active) {
      OverlayLogger.overlay(`Shoutout active on overlay for @${settings.shoutout.displayName}`);
      setShoutoutExiting(false);
      const durationMs = (settings.shoutout.durationSeconds || 15) * 1000;

      const timer = setTimeout(() => {
        setShoutoutExiting(true);
        setTimeout(() => {
          setSettings(prev => ({
            ...prev,
            shoutout: prev.shoutout ? { ...prev.shoutout, active: false } : null
          }));
          // Save clear command to server KV so old shoutouts never linger in database
          fetch('/api/save-settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { shoutout: null } })
          }).catch(() => {});
        }, 400);
      }, durationMs);

      return () => clearTimeout(timer);
    }
  }, [settings.shoutout?.triggeredAt, settings.shoutout?.active]);

  // Set up second tick for countdown timers and auto-delete expired goals
  useEffect(() => {
    const interval = setInterval(() => {
      const now = Date.now();
      setTimeTick(now);

      // Check for expired donation goals and auto-delete them
      const currentGoals = seSettingsRef.current.donationGoals;
      if (currentGoals && currentGoals.length > 0) {
        let hasDeletions = false;
        const validGoals = currentGoals.filter(g => {
          if (g.duration && g.duration > 0) {
            const lastTriggered = g.lastTriggered || 0;
            const durationMs = g.duration * 60 * 1000;
            const elapsed = now - lastTriggered;
            if (elapsed >= durationMs) {
              hasDeletions = true;
              return false; // Remove expired goal
            }
          }
          return true; // Keep active goals
        });

        if (hasDeletions) {
          OverlayLogger.overlay('Auto-deleting expired donation goals');
          fetch('/api/save-settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { donationGoals: validGoals } })
          }).catch(err => OverlayLogger.error('Failed to auto-delete expired goals:', err));
        }
      }
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  // Trigger visibility preview when donation settings change, so the user can see updates on the screen
  useEffect(() => {
    if (settings.showDonationGoals && settings.donationGoals && settings.donationGoals.length > 0) {
      const now = Date.now();
      const newExpiries: Record<string, number> = {};
      settings.donationGoals.forEach(g => {
        const duration = g.duration || 0;
        if (duration > 0) {
          // Set expiry to 20 seconds from now for settings change preview
          newExpiries[g.id] = now + 20000;
        }
      });
      setGoalExpiryTimestamps(prev => ({ ...prev, ...newExpiries }));
    }
  }, [
    settings.donationGoalsScale,
    settings.donationGoalsX,
    settings.donationGoalsY,
    settings.showDonationGoals,
    settings.donationGoals
  ]);


  const activeSocials = useMemo(() => {
    const list = [];
    if (settings.socialKickEnabled) list.push('kick');
    if (settings.socialTwitchEnabled) list.push('twitch');
    if (settings.socialXEnabled) list.push('x');
    if (settings.socialYoutubeEnabled) list.push('youtube');
    if (settings.socialInstagramEnabled) list.push('instagram');
    if (settings.socialTiktokEnabled) list.push('tiktok');
    return list;
  }, [
    settings.socialKickEnabled,
    settings.socialTwitchEnabled,
    settings.socialXEnabled,
    settings.socialYoutubeEnabled,
    settings.socialInstagramEnabled,
    settings.socialTiktokEnabled
  ]);


  // Rate-gating refs for external API calls
  const lastWeatherTime = useRef(0);
  const lastLocationTime = useRef(0);
  const lastGpsUpdateTime = useRef(0); // Track when we last got GPS data (use ref for synchronous updates)
  const lastGpsTimestamp = useRef(0); // Track the actual GPS timestamp from payload (not reception time)
  const weatherFetchInProgress = useRef(false); // Track if weather fetch is already in progress
  const locationFetchInProgress = useRef(false); // Track if location fetch is already in progress
  const lastCoords = useRef<[number, number] | null>(null);
  const lastCoordsTime = useRef(0);
  const lastSettingsHash = useRef<string>('');
  const lastRawLocation = useRef<LocationData | null>(null);
  const lastSuccessfulWeatherFetch = useRef(0); // Track when weather was last successfully fetched
  const lastSuccessfulLocationFetch = useRef(0); // Track when location was last successfully fetched

  // API rate limiting tracking (per-second only)
  // GPS update tracking for minimap
  const minimapFadeTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // Track last 3 speed readings for minimap visibility (need 3 consecutive readings > 5 km/h)
  const speedReadingsRef = useRef<number[]>([]); // Array of last 3 speed readings

  // Minimap speed-based visibility tracking
  const lowSpeedStartTimeRef = useRef<number | null>(null); // Track when speed dropped below 5 km/h
  const minimapHideDelayMs = Math.max(5, Math.min(300, Number(settings.minimapHideDelay) || 60)) * 1000;

  // Speed and altitude staleness tracking
  // Track GPS timestamps (from payload), not reception times, so staleness works when stationary
  const lastSpeedGpsTimestamp = useRef(0); // Track GPS timestamp when speed was last updated
  const lastAltitudeGpsTimestamp = useRef(0); // Track GPS timestamp when altitude was last updated
  const [speedUpdateTimestamp, setSpeedUpdateTimestamp] = useState(0); // State to trigger re-renders
  const [altitudeUpdateTimestamp, setAltitudeUpdateTimestamp] = useState(0); // State to trigger re-renders
  const [bitrateUpdateTimestamp, setBitrateUpdateTimestamp] = useState(0); // State to trigger re-renders
  const consecutiveBitrateFailuresRef = useRef(0);
  const consecutiveOfflineChecksRef = useRef(0);
  const consecutiveLowChecksRef = useRef(0);
  const consecutiveLiveChecksRef = useRef(0);

  // Helper: Check if GPS update is fresh (within 15 minutes)
  const isGpsUpdateFresh = (gpsUpdateTime: number, now: number): boolean => {
    return (now - gpsUpdateTime) <= GPS_FRESHNESS_TIMEOUT;
  };

  // Helper: Check if timezone is valid (not null/undefined/UTC placeholder)
  const isValidTimezone = (tz: string | null | undefined): boolean => {
    return tz !== null && tz !== undefined && tz !== 'UTC';
  };

  // Helper: Clear timeout safely
  const clearTimer = (timerRef: React.MutableRefObject<NodeJS.Timeout | null>) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };


  // Safe API call wrapper
  const safeApiCall = async (apiCall: () => Promise<unknown>, context: string): Promise<unknown> => {
    try {
      return await apiCall();
    } catch (error) {
      OverlayLogger.error(`${context} failed`, error);
      return null;
    }
  };

  // Ref to track current speed for minimap visibility (prevents infinite loops)
  const currentSpeedRef = useRef(0);

  // Update ref when speed changes
  useEffect(() => {
    currentSpeedRef.current = currentSpeed;
  }, [currentSpeed]);



  // Simplified minimap visibility logic:
  // - Show: Speed > 5 km/h for 3 consecutive RTIRL updates
  // - Hide: Speed < 5 km/h for more than 1 minute OR no GPS updates in 1 minute
  const updateMinimapVisibility = useCallback(() => {
    const now = Date.now();
    const timeSinceLastGps = lastGpsUpdateTime.current > 0 ? (now - lastGpsUpdateTime.current) : Infinity;
    const isGpsStale = timeSinceLastGps > minimapHideDelayMs;

    clearTimer(minimapFadeTimeoutRef);

    // Use ref to avoid dependency on currentSpeed state (prevents infinite loops)
    const speed = currentSpeedRef.current;

    if (settings.minimapSpeedBased) {
      // Check if GPS is stale (no updates in 1 minute) - hide after delay
      if (isGpsStale) {
        if (minimapVisible) {
          setMinimapVisible(false);
          setMinimapOpacity(0);
        } else {
          // Ensure opacity is 0 even if already hidden
          setMinimapOpacity(0);
        }
        // Clear speed readings and low speed timer when GPS is stale
        speedReadingsRef.current = [];
        lowSpeedStartTimeRef.current = null;
        return;
      }

      // GPS is fresh - check speed readings
      // Check if we have 3 consecutive readings > 5 km/h
      const hasThreeHighSpeedReadings = speedReadingsRef.current.length >= 3 &&
        speedReadingsRef.current.every(s => s > WALKING_PACE_THRESHOLD);

      if (speed > WALKING_PACE_THRESHOLD) {
        // Speed > 5 km/h - show minimap if we have 3 consecutive readings > 5 km/h
        if (hasThreeHighSpeedReadings) {
          // Reset low speed timer since we're moving
          lowSpeedStartTimeRef.current = null;

          if (!minimapVisible) {
            setMinimapVisible(true);
            setMinimapOpacity(1.0);
          } else {
            setMinimapOpacity(1.0);
          }
        }
      } else {
        // Speed < 5 km/h - start timer, hide after 1 minute
        if (minimapVisible) {
          // Start tracking when speed dropped below threshold
          if (lowSpeedStartTimeRef.current === null) {
            lowSpeedStartTimeRef.current = now;
          }

          // Check if configured hide delay has passed since speed dropped
          const timeSinceLowSpeed = now - lowSpeedStartTimeRef.current;
          if (timeSinceLowSpeed >= minimapHideDelayMs) {
            setMinimapVisible(false);
            setMinimapOpacity(0);
            speedReadingsRef.current = [];
            lowSpeedStartTimeRef.current = null;
          }
        } else {
          // Already hidden - ensure opacity is 0 and clear readings
          setMinimapOpacity(0);
          speedReadingsRef.current = [];
          lowSpeedStartTimeRef.current = null;
        }
      }
    } else if (settings.showMinimap) {
      // Manual show mode
      lowSpeedStartTimeRef.current = null; // Clear low speed timer in manual mode
      if (!minimapVisible) {
        setMinimapVisible(true);
        setMinimapOpacity(0);
        requestAnimationFrame(() => setMinimapOpacity(1.0));
      } else {
        setMinimapOpacity(1.0);
      }
    } else {
      // Manual hide mode (showMinimap is false and minimapSpeedBased is false)
      // Hide immediately when manually turned off (no fade delay)
      speedReadingsRef.current = [];
      lowSpeedStartTimeRef.current = null;
      setMinimapVisible(false);
      setMinimapOpacity(0);
      // Clear any pending fade timeout
      clearTimer(minimapFadeTimeoutRef);
    }
  }, [settings.showMinimap, settings.minimapSpeedBased, minimapVisible, minimapHideDelayMs]);

  // Track the last locationDisplay value to detect actual changes
  const lastLocationDisplayRef = useRef<string | undefined>(undefined);

  // Update settings hash and re-format location ONLY when locationDisplay changes
  useEffect(() => {
    const newHash = JSON.stringify(settings);
    const hashChanged = newHash !== lastSettingsHash.current;
    const locationDisplayChanged = settings.locationDisplay !== lastLocationDisplayRef.current;
    lastSettingsHash.current = newHash;
    lastLocationDisplayRef.current = settings.locationDisplay;

    // Only re-format location when locationDisplay actually changes
    // Other settings changes (showWeather, showMinimap, etc.) don't need location re-formatting
    if (!locationDisplayChanged) {
      return; // Skip re-formatting if locationDisplay hasn't changed
    }

    // Re-render location display instantly from cached raw data if available
    // This ensures location display updates immediately when settings change
    // IMPORTANT: Only re-format if we have complete location data (not just country)
    // This prevents trying to format incomplete fallback data
    const hasCompleteLocationData = lastRawLocation.current && (
      lastRawLocation.current.city ||
      lastRawLocation.current.town ||
      lastRawLocation.current.village ||
      lastRawLocation.current.municipality ||
      lastRawLocation.current.neighbourhood ||
      lastRawLocation.current.suburb ||
      lastRawLocation.current.district
    );

    // Re-format location when locationDisplay changes if we have complete location data
    if (hasCompleteLocationData && settings.locationDisplay !== 'hidden') {
      try {
        const formatted = formatLocation(lastRawLocation.current!, settings.locationDisplay);
        // Log only when locationDisplay actually changes (reduced verbosity)
        // Force update location state to trigger re-render with new format
        setLocation({
          primary: formatted.primary || '',
          secondary: formatted.secondary,
          countryCode: lastRawLocation.current!.countryCode || ''
        });
        setHasIncompleteLocationData(false); // Clear incomplete flag when re-formatting
      } catch (error) {
        OverlayLogger.warn('Location re-formatting failed on settings change', { error });
        // Ignore formatting errors; UI will update on next normal cycle
      }
    } else if (locationDisplayChanged && !hasCompleteLocationData && settingsLoadedRef.current) {
      // Only log if settings have been loaded (not initial default state)
      // Log when locationDisplay changes but we don't have complete location data yet
      if (lastRawLocation.current) {
        OverlayLogger.location('Location display mode changed but no complete location data available yet', {
          mode: settings.locationDisplay
        });
      } else {
        OverlayLogger.location('Location display mode changed but no raw location data cached yet', {
          mode: settings.locationDisplay
        });
      }
    }
  }, [settings.locationDisplay]); // Only depend on locationDisplay, not entire settings object

  // Combined minimap visibility updates - simpler than multiple separate effects
  useEffect(() => {
    try {
      // Clear speed readings and timers when switching modes or disabling minimap
      if (!settings.minimapSpeedBased) {
        speedReadingsRef.current = [];
        lowSpeedStartTimeRef.current = null;
      }
      updateMinimapVisibility();
    } catch (error) {
      OverlayLogger.error('Failed to update minimap visibility', error);
      // Don't throw - allow overlay to continue functioning
    }
  }, [settings.showMinimap, settings.minimapSpeedBased, currentSpeed, updateMinimapVisibility]);

  // Periodic check for GPS staleness (speed-based mode only)
  useEffect(() => {
    if (!settings.minimapSpeedBased) return;

    const interval = setInterval(() => {
      try {
        updateMinimapVisibility();
      } catch (error) {
        OverlayLogger.error('Failed to update minimap visibility in staleness check', error);
      }
    }, MINIMAP_STALENESS_CHECK_INTERVAL);

    return () => clearInterval(interval);
  }, [settings.minimapSpeedBased, updateMinimapVisibility]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      clearTimer(minimapFadeTimeoutRef);
    };
  }, []);




  // Rate limiting is handled by checkRateLimit() from rate-limiting.ts
  // This ensures both per-second (1/sec) and daily (5,000/day) limits are enforced






  // Refs
  const timeUpdateTimer = useRef<NodeJS.Timeout | null>(null);

  // Global error handling - suppress harmless errors, log others
  useEffect(() => {
    const isHarmlessChromeError = (message: string | undefined, source?: string): boolean => {
      if (!message) return false;
      return message.includes('chrome is not defined') ||
        (message.includes('chrome') && (source?.includes('rtirl') ?? false));
    };

    const handleError = (event: ErrorEvent) => {
      if (isHarmlessChromeError(event.message, event.filename)) {
        event.preventDefault();
        return;
      }
      // Suppress noisy RTIRL library JSONP errors
      if (event.message && event.message.includes('pRTLPCB is not defined')) {
        event.preventDefault();
        return;
      }
      OverlayLogger.error('Unhandled error', {
        message: event.message,
        filename: event.filename
      });
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason?.toString() || '';
      if (isHarmlessChromeError(reason)) {
        event.preventDefault();
        return;
      }
      OverlayLogger.error('Unhandled promise rejection', { reason: event.reason });
      event.preventDefault();
    };

    const originalOnError = window.onerror;
    window.onerror = (message, source, lineno, colno, error) => {
      if (typeof message === 'string' && isHarmlessChromeError(message, source || undefined)) {
        return true;
      }
      return originalOnError ? originalOnError(message, source, lineno, colno, error) : false;
    };

    window.addEventListener('error', handleError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    return () => {
      window.removeEventListener('error', handleError);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
      window.onerror = originalOnError;
    };
  }, []);


  // Helper function to format time/date using timezone
  // Uses toLocaleString directly - simpler than storing formatters in refs
  const formatTime = useCallback((tz: string | null): { time: string; date: string } => {
    if (!isValidTimezone(tz)) {
      return { time: '', date: '' };
    }

    // TypeScript: tz is guaranteed to be string here due to isValidTimezone check
    const timezone = tz as string;

    try {
      const now = new Date();
      return {
        time: now.toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZone: timezone,
        }),
        date: now.toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          timeZone: timezone,
        }),
      };
    } catch (error) {
      OverlayLogger.warn('Invalid timezone format, using UTC fallback', { timezone: tz, error });
      // Fallback to UTC
      const now = new Date();
      return {
        time: now.toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZone: 'UTC',
        }),
        date: now.toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC',
        }),
      };
    }
  }, []);

  // Helper functions to update data - always update (no GPS staleness check)
  // Visibility is controlled by "Hidden" option in location display mode
  const updateLocation = useCallback((locationData: { primary: string; secondary?: string; countryCode?: string }) => {
    setLocation(locationData);
    locationRef.current = locationData;
    lastSuccessfulLocationFetch.current = Date.now();
  }, []);

  const updateWeather = useCallback((weatherData: WeatherData) => {
    setWeather(weatherData);
    weatherRef.current = weatherData;
    lastSuccessfulWeatherFetch.current = Date.now();
  }, []);

  // Single function to update timezone - used by all sources (LocationIQ, OpenWeatherMap, RTIRL)
  // Timezone updates even when GPS is stale - we need accurate timezone for time display
  const updateTimezone = useCallback((timezoneData: string) => {
    if (!isValidTimezone(timezoneData)) {
      return; // Don't set invalid timezones
    }
    setTimezone(timezoneData);
    timezoneRef.current = timezoneData;
    // Don't call markGpsReceived() here - timezone updates even when GPS is stale
    // Location/weather visibility is controlled separately by hasReceivedFreshGps
  }, []);

  // Extract GPS coordinates from RTIRL payload
  const extractCoordinates = useCallback((payload: RTIRLPayload): [number, number] | null => {
    if (!payload.location) return null;

    let lat: number | null = null;
    let lon: number | null = null;

    if ('lat' in payload.location && 'lon' in payload.location) {
      lat = payload.location.lat;
      lon = payload.location.lon;
    } else if ('latitude' in payload.location && 'longitude' in payload.location) {
      lat = (payload.location as { latitude: number }).latitude;
      lon = (payload.location as { longitude: number }).longitude;
    }

    if (lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return [lat, lon];
    }

    return null;
  }, []);

  // Extract GPS timestamp from RTIRL payload
  const extractGpsTimestamp = useCallback((payload: RTIRLPayload): number => {
    const payloadWithTimestamp = payload as RTIRLPayload & {
      timestamp?: number;
      time?: number;
      reportedAt?: number;
      updatedAt?: number;
    };

    const payloadTimestamp = payloadWithTimestamp.reportedAt ||
      payloadWithTimestamp.updatedAt ||
      payloadWithTimestamp.timestamp ||
      payloadWithTimestamp.time;

    return payloadTimestamp && typeof payloadTimestamp === 'number'
      ? payloadTimestamp
      : Date.now();
  }, []);

  // Calculate speed from RTIRL payload and coordinates
  const calculateSpeed = useCallback((
    payload: RTIRLPayload,
    lat: number,
    lon: number,
    prevCoords: [number, number] | null,
    prevGpsTimestamp: number,
    gpsUpdateTime: number,
    wasGpsDataStale: boolean
  ): number => {
    if (wasGpsDataStale) return 0;

    // Try RTIRL speed first (preferred source)
    // RTIRL provides speed in m/s (meters per second), convert to km/h
    if (typeof payload === 'object' && payload !== null && 'speed' in payload) {
      const rawSpeedValue = (payload as RTIRLPayload).speed;
      if (typeof rawSpeedValue === 'number' && rawSpeedValue >= 0) {
        // Convert m/s to km/h: multiply by 3.6
        // Example: 25.5 m/s × 3.6 = 91.8 km/h (≈ 57 mph)
        return rawSpeedValue * 3.6;
      }
    }

    // Calculate from coordinates as fallback
    if (!prevCoords || prevGpsTimestamp <= 0) return 0;

    const movedMeters = distanceInMeters(lat, lon, prevCoords[0], prevCoords[1]);
    const timeDiffSeconds = (gpsUpdateTime - prevGpsTimestamp) / 1000;
    const timeDiffHours = timeDiffSeconds / 3600;
    const MIN_TIME_SECONDS = 0.5;

    if (timeDiffHours > 0 && timeDiffSeconds >= MIN_TIME_SECONDS && movedMeters > 0) {
      return (movedMeters / 1000) / timeDiffHours;
    } else if (movedMeters === 0 && timeDiffSeconds > 0) {
      return 0;
    }

    return 0;
  }, []);

  // Time and date updates - simplified single useEffect
  // Updates immediately when timezone changes, then every minute
  useEffect(() => {
    if (!isValidTimezone(timezone)) {
      setTimeDisplay({ time: '', date: '' });
      return;
    }

    let isActive = true;

    // Update function - formats time using current timezone
    const updateTime = () => {
      if (!isActive) return;
      const formatted = formatTime(timezone);
      if (isActive) {
        setTimeDisplay(formatted);
        timeDisplayRef.current = formatted;
      }
    };

    // Immediate update when timezone changes
    updateTime();

    // Calculate delay until next minute boundary for clean updates
    const now = new Date();
    const msUntilNextMinute = (60 - now.getSeconds()) * 1000 - now.getMilliseconds();

    // Schedule first update at minute boundary, then every minute
    const timeoutId = setTimeout(() => {
      if (!isActive) return;
      updateTime();
      // Start interval for regular updates
      timeUpdateTimer.current = setInterval(updateTime, 60000);
    }, Math.max(0, msUntilNextMinute));

    return () => {
      isActive = false;
      clearTimeout(timeoutId);
      if (timeUpdateTimer.current) {
        clearInterval(timeUpdateTimer.current);
        timeUpdateTimer.current = null;
      }
    };
  }, [timezone, formatTime]);


  const todoProgressSettings = useMemo(() => ({
    dailySubCurrent: settings.dailySubCurrent,
    dailySubLastReset: settings.dailySubLastReset,
    totalSubCurrent: settings.totalSubCurrent,
    todoTotalSubsLabel: settings.todoTotalSubsLabel,
    todoDailySubsLabel: settings.todoDailySubsLabel,
    todoChallengeSubsLabel: settings.todoChallengeSubsLabel,
  }), [
    settings.dailySubCurrent,
    settings.dailySubLastReset,
    settings.totalSubCurrent,
    settings.todoTotalSubsLabel,
    settings.todoDailySubsLabel,
    settings.todoChallengeSubsLabel,
  ]);

  // Filter todos: show all todos that are not marked hidden
  const visibleTodos = useMemo(() => {
    if (!settings.todos || settings.todos.length === 0) {
      return [];
    }

    return sortTodosForDisplay(
      settings.todos.filter((todo) => !todo.hidden),
      todoProgressSettings
    );
  }, [settings.todos, todoProgressSettings]);

  const renderTodoListBox = useCallback((position: 'left' | 'right') => {
    if (!settings.showTodoList || visibleTodos.length === 0 || (settings.todoListPosition || 'left') !== position) {
      return null;
    }

    const isRight = position === 'right';
    const hideTodoBg = !settings.showBackground || settings.todoShowBackground === false;

    return (
      <div
        className={`todo-list-box ${hideTodoBg ? 'no-background' : 'overlay-box'}`}
        style={{
          marginTop: '12px',
          alignSelf: isRight ? 'flex-end' : 'flex-start',
          transform: `translate(${settings.todoX || 0}px, ${-(settings.todoY || 0)}px) scale(${settings.todoScale || 1.0})`,
          transformOrigin: isRight ? 'top right' : 'top left',
          ...(!hideTodoBg ? { padding: '10px 14px', borderRadius: '12px' } : {}),
        }}
      >
        {settings.todoTitle && (
          <div
            className="todo-header-title"
            style={{
              fontSize: `${((settings.todoTitleScale ?? 1.0) * 0.8).toFixed(3)}em`,
              fontWeight: 'bold',
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              opacity: 0.9,
              paddingBottom: '6px',
              marginBottom: '6px',
              borderBottom: '1px solid rgba(255,255,255,0.18)',
            }}
          >
            {settings.todoTitle}
          </div>
        )}
        {visibleTodos.map((todo) => {
          const progress = getTodoSubProgress(todo, todoProgressSettings);
          const pct = progress.subTarget > 0
            ? Math.min(100, (progress.subCurrent / progress.subTarget) * 100)
            : 0;

          if (progress.status === 'do_challenge') {
            return (
              <div key={todo.id} className="todo-item challenge-ready">
                <span className="todo-checkbox-icon">🔥</span>
                <span className="todo-text">
                  {todo.text}
                  <span className="todo-sub-pill ready">
                    DO CHALLENGE • {progress.subCurrent}/{progress.subTarget} {progress.subLabel}
                  </span>
                </span>
              </div>
            );
          }

          if (progress.status === 'waiting_subs') {
            return (
              <div key={todo.id} className="todo-item challenge-waiting">
                <div className="todo-challenge-row">
                  <span className="todo-checkbox-icon">🔔</span>
                  <span className="todo-text">
                    {todo.text}
                    <span className="todo-sub-pill waiting">
                      {progress.subCurrent}/{progress.subTarget} {progress.subLabel}
                    </span>
                  </span>
                </div>
                <div className="todo-sub-mini-track">
                  <div className="todo-sub-mini-fill" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          }

          return (
            <div key={todo.id} className={`todo-item ${todo.completed ? 'completed' : ''}`}>
              <span className="todo-checkbox-icon">{todo.completed ? '✓' : '☐'}</span>
              <span className="todo-text">
                {todo.text}
                {progress.isSubChallenge && todo.completed && (
                  <span className="todo-sub-pill ready" style={{ opacity: 0.75 }}>
                    DONE • {progress.subTarget} {progress.subLabel}
                  </span>
                )}
                {!progress.isSubChallenge && todo.goal !== undefined && todo.goal > 0 && (
                  <span className="todo-goal-progress" style={{ opacity: 0.8, fontSize: '0.85em', fontWeight: 'bold', marginLeft: '6px' }}>
                    ({todo.current ?? 0}/{todo.goal})
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>
    );
  }, [
    settings.showTodoList,
    settings.todoListPosition,
    settings.showBackground,
    settings.todoShowBackground,
    settings.todoX,
    settings.todoY,
    settings.todoScale,
    settings.todoTitle,
    settings.todoTitleScale,
    todoProgressSettings,
    visibleTodos,
  ]);

  // Donation goals memoized JSX — only custom goals list (no Total Tips / Daily Tips)
  const donationGoalsJSX = useMemo(() => {
    if (!settings.showDonationGoals && !settings.showSubGoals) {
      return null;
    }

    const hideBg = !settings.showBackground || settings.donoShowBackground === false;

    const goals = settings.donationGoals ?? [];
    const visibleGoals = goals.filter(g => !g.hidden);

    if (!settings.showDonationGoals || visibleGoals.length === 0) {
      return null;
    }

    return (
      <div
        className={`overlay-box donation-goals-box ${hideBg ? 'no-background' : ''} theme-${settings.globalTheme || 'default'}`}
        style={{
          marginTop: '12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
          minWidth: '220px',
          maxWidth: '320px',
          alignSelf: settings.todoListPosition === 'right' ? 'flex-end' : 'flex-start',
          transform: `translate(${settings.donationGoalsX || 0}px, ${settings.donationGoalsY || 0}px) scale(${settings.donationGoalsScale || 1})`,
          transformOrigin: settings.todoListPosition === 'right' ? 'top right' : 'top left',
          pointerEvents: 'none',
          padding: '12px 16px',
          filter: 'drop-shadow(0 4px 8px rgba(0, 0, 0, 0.4))',
        }}
      >
        <style>{`
          @keyframes slideShine {
            0% { transform: skewX(-20deg) translateX(-150%); }
            50% { transform: skewX(-20deg) translateX(150%); }
            100% { transform: skewX(-20deg) translateX(150%); }
          }
        `}</style>

        {/* Live Donation / Sub / Cheer Alert Toast */}
        {donationToast && (
          <div
            className={`dono-toast ${donationToast.phase}`}
            style={{
              marginBottom: '4px',
            }}
          >
            <span className="dono-toast-icon">{donationToast.icon}</span>
            <div className="dono-toast-body">
              <span className="dono-toast-name">{donationToast.username} {donationToast.label}</span>
              <span className="dono-toast-amount">{donationToast.amount}</span>
            </div>
          </div>
        )}
        {visibleGoals.map(goal => {
          const goalTarget = goal.goal || 100;
          const goalCurrent = goal.current || 0;
          const pct = goalTarget > 0 ? Math.min(100, (goalCurrent / goalTarget) * 100) : 0;
          const done = pct >= 100;

          return (
            <div key={goal.id} style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', marginBottom: '4px' }}>
              {/* Progress bar with text inside */}
              <div style={{
                position: 'relative',
                minHeight: 46,
                padding: '4px 0',
                borderRadius: 8,
                background: hideBg ? 'rgba(0,0,0,0.6)' : 'rgba(0,0,0,0.25)',
                boxShadow: 'inset 0 1px 4px rgba(0,0,0,0.6)',
                width: '100%',
                border: '1px solid rgba(255,255,255,0.05)',
                display: 'flex',
                alignItems: 'center',
                overflow: 'hidden'
              }}>
                {/* Glow behind the bar */}
                <div style={{
                  position: 'absolute',
                  top: 0, left: 0, bottom: 0,
                  width: `${pct}%`,
                  background: done ? '#fbbf24' : '#22d3ee',
                  filter: 'blur(4px)',
                  opacity: 0.5,
                  transition: 'width 0.8s cubic-bezier(0.34,1.56,0.64,1)',
                  borderRadius: 8,
                }} />
                
                {/* Actual bar fill */}
                <div style={{
                  position: 'absolute',
                  top: 0, left: 0, bottom: 0,
                  width: `${pct}%`,
                  background: done 
                    ? 'linear-gradient(90deg, #f59e0b, #fbbf24, #fcd34d)' 
                    : 'linear-gradient(90deg, #0284c7, #0ea5e9, #38bdf8)',
                  transition: 'width 0.8s cubic-bezier(0.34,1.56,0.64,1)',
                  boxShadow: 'inset 0 1px 1px rgba(255,255,255,0.4), inset 0 -1px 2px rgba(0,0,0,0.2)',
                  borderRadius: 8,
                  overflow: 'hidden'
                }}>
                  {/* Highlight stripe on the bar */}
                  <div style={{
                    position: 'absolute',
                    top: 0, left: 0, right: 0, height: '40%',
                    background: 'linear-gradient(180deg, rgba(255,255,255,0.3) 0%, rgba(255,255,255,0) 100%)',
                  }} />
                  {/* Subtle animated shine */}
                  <div style={{
                    position: 'absolute',
                    top: 0, left: 0, bottom: 0, width: '50%',
                    background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.3), transparent)',
                    animation: 'slideShine 3s infinite ease-in-out'
                  }} />
                </div>

                {/* Content over the bar */}
                <div style={{
                  position: 'relative',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  alignItems: 'center',
                  width: '100%',
                  padding: '4px 12px',
                  zIndex: 2,
                  gap: '2px'
                }}>
                  <span style={{ 
                    color: done ? '#fbbf24' : '#fff', 
                    fontWeight: 800, 
                    fontSize: '0.95em', 
                    textShadow: '0 1px 3px rgba(0,0,0,0.8), 0 0 2px rgba(0,0,0,0.5)', 
                    textTransform: 'uppercase', 
                    letterSpacing: '0.05em',
                    lineHeight: '1.2',
                    textAlign: 'center',
                    whiteSpace: 'normal',
                    overflowWrap: 'break-word',
                  }}>
                    {goal.name}
                  </span>
                  <span style={{ 
                    color: done ? '#fbbf24' : '#fff', 
                    fontWeight: 800, 
                    fontSize: '0.95em', 
                    textShadow: '0 1px 3px rgba(0,0,0,0.8), 0 0 2px rgba(0,0,0,0.5)',
                    fontVariantNumeric: 'tabular-nums',
                    textAlign: 'center'
                  }}>
                    <span style={{ color: '#fff', fontSize: '1.15em' }}>
                      ${goalCurrent.toLocaleString(undefined, { minimumFractionDigits: goalCurrent % 1 !== 0 ? 2 : 0, maximumFractionDigits: 2 })}
                    </span>
                    <span style={{ opacity: 0.8 }}>
                      {' '} / ${goalTarget.toLocaleString(undefined, { minimumFractionDigits: goalTarget % 1 !== 0 ? 2 : 0, maximumFractionDigits: 2 })}
                    </span>
                  </span>
                </div>
              </div>
              
              {/* Countdown Timer */}
              {goal.duration && goal.duration > 0 ? (() => {
                const lastTriggered = goal.lastTriggered || 0;
                const durationMs = goal.duration * 60 * 1000;
                const elapsed = timeTick - lastTriggered;
                const remaining = Math.max(0, durationMs - elapsed);
                if (remaining > 0) {
                  const totalSecs = Math.ceil(remaining / 1000);
                  const mins = Math.floor(totalSecs / 60);
                  const secs = totalSecs % 60;
                  return (
                    <div style={{ display: 'flex', justifyContent: 'center', marginTop: '-2px' }}>
                      <span style={{ color: '#fff', fontSize: '0.7em', fontWeight: 600, opacity: 0.8, textShadow: 'var(--text-shadow)' }}>
                        ⏱️ {mins}:{secs.toString().padStart(2, '0')}
                      </span>
                    </div>
                  );
                }
                return null;
              })() : null}
            </div>
          );
        })}
      </div>
    );
  }, [
    settings.showDonationGoals, settings.showSubGoals, settings.todoListPosition,
    settings.donationGoalsX, settings.donationGoalsY, settings.donationGoalsScale,
    settings.showBackground, settings.donoShowBackground, settings.globalTheme,
    settings.donationGoals, timeTick, donationToast,
  ]);


  const lastDistanceSaveAtRef = useRef<number>(0);
  const distanceSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const totalDistanceTrackedRef = useRef<number>(0);

  // Clean up legacy completed todo timestamps and load total distance from localStorage on mount
  useEffect(() => {
    try {
      localStorage.removeItem('overlay-completed-todos');
    } catch {}

    // Load total distance from localStorage
    try {
      const storedDistance = localStorage.getItem(DISTANCE_STORAGE_KEY);
      if (storedDistance) {
        const parsedDistance = parseFloat(storedDistance);
        if (!isNaN(parsedDistance)) {
          totalDistanceTrackedRef.current = parsedDistance;
          lastDistanceSaveAtRef.current = Date.now();
          setTotalDistanceTracked(parsedDistance);
          OverlayLogger.overlay(`Loaded total distance from localStorage: ${Math.round(parsedDistance)}m`);
        }
      }
    } catch (error) {
      OverlayLogger.warn('Failed to load distance from localStorage', { error });
    }

    const flushDistanceOnExit = () => {
      if (distanceSaveTimerRef.current) {
        clearTimeout(distanceSaveTimerRef.current);
        distanceSaveTimerRef.current = null;
      }
      if (totalDistanceTrackedRef.current > 0) {
        try {
          localStorage.setItem(DISTANCE_STORAGE_KEY, totalDistanceTrackedRef.current.toString());
        } catch {}
      }
    };

    window.addEventListener('pagehide', flushDistanceOnExit);
    return () => {
      window.removeEventListener('pagehide', flushDistanceOnExit);
      flushDistanceOnExit();
    };
  }, []); // Run once on mount

  // Persist distance to localStorage (throttled to at most once every 10s during movement)
  useEffect(() => {
    totalDistanceTrackedRef.current = totalDistanceTracked;
    if (totalDistanceTracked <= 0) return;

    const persistDistance = (distance: number) => {
      try {
        localStorage.setItem(DISTANCE_STORAGE_KEY, distance.toString());
        lastDistanceSaveAtRef.current = Date.now();
      } catch (error) {
        OverlayLogger.warn('Failed to save distance to localStorage', { error });
      }
    };

    const elapsed = Date.now() - lastDistanceSaveAtRef.current;
    if (elapsed >= 10000) {
      if (distanceSaveTimerRef.current) {
        clearTimeout(distanceSaveTimerRef.current);
        distanceSaveTimerRef.current = null;
      }
      persistDistance(totalDistanceTracked);
    } else if (!distanceSaveTimerRef.current) {
      distanceSaveTimerRef.current = setTimeout(() => {
        distanceSaveTimerRef.current = null;
        if (totalDistanceTrackedRef.current > 0) {
          persistDistance(totalDistanceTrackedRef.current);
        }
      }, 10000 - elapsed);
    }
  }, [totalDistanceTracked]);

  // Clear localStorage Auto-GPS distance when dashboard dispatches a distance reset timestamp
  useEffect(() => {
    const resetTs = settings.distanceResetTimestamp || 0;
    if (resetTs <= 0) return;
    const DISTANCE_RESET_TS_KEY = 'overlay-distance-reset-ts';
    try {
      const lastHandled = Number(localStorage.getItem(DISTANCE_RESET_TS_KEY) || '0');
      if (resetTs > lastHandled) {
        localStorage.setItem(DISTANCE_RESET_TS_KEY, String(resetTs));
        localStorage.removeItem(DISTANCE_STORAGE_KEY);
        if (distanceSaveTimerRef.current) {
          clearTimeout(distanceSaveTimerRef.current);
          distanceSaveTimerRef.current = null;
        }
        totalDistanceTrackedRef.current = 0;
        lastDistanceSaveAtRef.current = Date.now();
        setTotalDistanceTracked(0);
        OverlayLogger.overlay(`Cleared tracked Auto-GPS distance from reset signal (${resetTs})`);
      }
    } catch {}
  }, [settings.distanceResetTimestamp]);


  // StreamElements Realtime Donation Integration
  // Automatically connects when streamElementsToken is present.
  // twitchRevenueSplit is read via seSettingsRef so we never need to tear down and rebuild the socket for that alone.
  useEffect(() => {
    // Disconnect any existing socket when token is cleared or disabled
    if (!settings.streamElementsToken || settings.streamElementsEnabled === false) {
      if (seSocketRef.current) {
        seSocketRef.current.disconnect();
        seSocketRef.current = null;
      }
      return;
    }

    // If a socket already exists (same token), don't create another one
    if (seSocketRef.current) return;

    const token = settings.streamElementsToken;

    import('socket.io-client').then(({ io }) => {
      // Double-check: another render might have beaten us to it
      if (seSocketRef.current) return;

      OverlayLogger.overlay('Connecting to StreamElements realtime server...');
      const socket = io('https://realtime.streamelements.com', {
        transports: ['websocket']
      });
      seSocketRef.current = socket;

      socket.on('connect', () => {
        OverlayLogger.overlay('Connected to StreamElements realtime server');
        socket.emit('authenticate', { method: 'jwt', token });
      });

      socket.on('authenticated', (data: any) => {
        OverlayLogger.overlay('Successfully authenticated with StreamElements');
        // Fetch total subs from SE API on connect
        const channelId = data?.channelId;
        if (channelId) seChannelIdRef.current = channelId;
        const currentToken = seSettingsRef.current.streamElementsToken;
        if (channelId && currentToken && seSettingsRef.current.seAutoSyncTotals !== false) {
           fetch(`https://api.streamelements.com/kappa/v2/sessions/${channelId}`, {
              headers: { Authorization: `Bearer ${currentToken}` }
           })
           .then(res => res.json())
           .then(sessionData => {
              const subTotalData = sessionData?.data?.['subscriber-total'] ?? sessionData?.data?.['subscriber-points'] ?? sessionData?.data?.['subscriber-session'];
              const subTotal = typeof subTotalData === 'object' && subTotalData !== null
                ? (subTotalData.count ?? subTotalData.amount)
                : (typeof subTotalData === 'number' ? subTotalData : undefined);
              const tipTotal = sessionData?.data?.['tip-total']?.amount ?? sessionData?.data?.['tip-total']?.count;
              const updates: any = {};
              
              if (typeof subTotal === 'number' && seSettingsRef.current.totalSubCurrent !== subTotal && !seSettingsRef.current.twitchToken) {
                 updates.totalSubCurrent = subTotal;
              }
              if (typeof tipTotal === 'number' && seSettingsRef.current.totalTipCurrent !== tipTotal) {
                 updates.totalTipCurrent = tipTotal;
              }
              
              if (Object.keys(updates).length > 0) {
                 OverlayLogger.overlay(`Syncing Totals from StreamElements: Subs=${subTotal ?? 'N/A'}, Tips=${tipTotal ?? 'N/A'}`);
                 fetch('/api/save-settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ settings: updates })
                 }).catch(err => OverlayLogger.error('Failed to sync totals to KV:', err));
              }
           })
           .catch(err => OverlayLogger.error('Failed to fetch SE session data:', err));
        }
      });

      socket.on('unauthorized', (err: any) => {
        OverlayLogger.error('StreamElements authentication failed:', err);
      });

      const showDonoToast = (username: string, amountStr: string, label: string, icon: string) => {
        if (donationToastTimerRef.current) clearTimeout(donationToastTimerRef.current);
        setDonationToast({ username, amount: amountStr, label, icon, phase: 'entering' });
        donationToastTimerRef.current = setTimeout(() => {
          setDonationToast(prev => prev ? { ...prev, phase: 'exiting' } : null);
          donationToastTimerRef.current = setTimeout(() => setDonationToast(null), 400);
        }, 4000);
      };

      // Global dedup set — one set shared across event + event:test listeners
      // Prevents double-counting when SE fires both for the same replay
      const recentEventIds = new Set<string>();
      
      // Cache recent community gift senders to ignore duplicate individual sub events
      const recentCommunityGifts = new Set<string>();
      
      // Buffer individual gifts to catch bulk gifts from SE emulator
      const giftBuffers = new Map<string, { count: number; tier: string; timer: NodeJS.Timeout }>();

      const handleSEEvent = (rawEvent: any) => {
        if (!rawEvent) return;
        
        // Normalize: production events place details in rawEvent.data, test/replays place them in rawEvent.event
        const data = rawEvent.data || rawEvent.event || rawEvent;
        if (!data) return;

        const rawTypeStr =
          typeof rawEvent.type === 'string' && rawEvent.type ? rawEvent.type :
          typeof rawEvent.listener === 'string' && rawEvent.listener ? rawEvent.listener :
          typeof rawEvent.event === 'string' ? rawEvent.event :
          typeof data.type === 'string' ? data.type : '';
        const eventType = rawTypeStr.toLowerCase();
        const username = data.username || data.name || data.nick || 'Anonymous';
        const chatText = (data.text || data.message || data.comment || data.body || '').trim();
        
        const dedupKey = rawEvent._id || data._id || `${eventType}-${data.amount || ''}-${chatText || ''}-${username}`;
        
        if (recentEventIds.has(dedupKey)) {
          OverlayLogger.overlay(`SE duplicate ignored: ${dedupKey}`);
          return;
        }
        recentEventIds.add(dedupKey);
        setTimeout(() => recentEventIds.delete(dedupKey), 3000);

        let amount: number | null = null;
        let subCount = 0;
        let sourceType: 'tip' | 'cheer' | 'sub' = 'tip';
        let eventUsername = username;
        // Read latest settings from ref — no stale closure risk
        const currentSettings = seSettingsRef.current;

        // ── Tip / Donation / Superchat ─────────────────────────────────
        if (
          eventType === 'tip' ||
          eventType === 'donation' ||
          eventType.includes('tip') ||
          eventType.includes('donation') ||
          eventType.includes('superchat')
        ) {
          sourceType = 'tip';
          if (typeof data.amount === 'number') {
            amount = data.amount;
          } else if (typeof data.amount === 'string') {
            const parsed = parseFloat(data.amount);
            if (!isNaN(parsed)) amount = parsed;
          }
          if (amount !== null) {
            OverlayLogger.overlay(`SE Tip: $${amount} from ${username}`);
            showDonoToast(username, `$${amount.toFixed(2)}`, 'DONATED', '💸');
          }
        }

        // ── Cheer / Bits ─────────────────────────────────────────────────
        // Streamers receive $0.01/bit — Twitch takes cut at viewer purchase
        else if (eventType === 'cheer' || eventType.includes('cheer')) {
          sourceType = 'cheer';
          let bits: number | null = null;
          if (typeof data.amount === 'number') {
            bits = data.amount;
          } else if (typeof data.amount === 'string') {
            const parsed = parseInt(data.amount);
            if (!isNaN(parsed)) bits = parsed;
          }
          if (bits !== null) {
            amount = parseFloat((bits * 0.01).toFixed(2));
            OverlayLogger.overlay(`SE Cheer: ${bits} bits = $${amount} from ${username}`);
            showDonoToast(username, `${bits} BITS`, 'CHEERED', '⚡');
          }
        }

        // ── Subscriber ───────────────────────────────────────────────────
        // Twitch keeps 50% by default — configurable via twitchRevenueSplit
        else if (eventType === 'subscriber' || eventType.includes('sub') || eventType.includes('community') || eventType.includes('gift')) {
          const isCommunityEvent = eventType.includes('community') || data.bulkGifted === true;
          
          // Identify the gifter early to check for duplicates
          const isGift = data.gifted === true || data.isGift === true || data.sender !== undefined || isCommunityEvent;
          const gifterName = (data.sender || username).toLowerCase();

          // If this is a community gift summary event, register the gifter in our cache for 10 seconds
          if (isCommunityEvent) {
             recentCommunityGifts.add(gifterName);
             setTimeout(() => recentCommunityGifts.delete(gifterName), 10000);
          } else if (isGift && data.sender) {
             // If this is an individual gift event, and we recently saw a community gift from this sender, IGNORE it!
             if (recentCommunityGifts.has(gifterName)) {
                OverlayLogger.overlay(`Ignoring individual sub from bulk gift for ${gifterName}`);
                return;
             }
             
             // No native community event seen (e.g. SE Emulator). Buffer this to catch bulk gifts!
             const existingBuffer = giftBuffers.get(gifterName);
             if (existingBuffer) {
                existingBuffer.count += 1;
                clearTimeout(existingBuffer.timer);
                existingBuffer.timer = setTimeout(() => {
                   const finalCount = giftBuffers.get(gifterName)?.count || 1;
                   giftBuffers.delete(gifterName);
                   handleSEEvent({
                      type: 'communityGiftPurchase',
                      data: {
                         username: gifterName,
                         amount: finalCount,
                         tier: existingBuffer.tier,
                         bulkGifted: true,
                         // Generate a unique ID to avoid deduping out our own synthetic event
                         _id: `synthetic-${Date.now()}-${Math.random()}`
                      }
                   });
                }, 1500);
                return;
             } else {
                const timer = setTimeout(() => {
                   const finalCount = giftBuffers.get(gifterName)?.count || 1;
                   giftBuffers.delete(gifterName);
                   handleSEEvent({
                      type: 'communityGiftPurchase',
                      data: {
                         username: gifterName,
                         amount: finalCount,
                         tier: String(data.tier ?? '1000'),
                         bulkGifted: true,
                         _id: `synthetic-${Date.now()}-${Math.random()}`
                      }
                   });
                }, 1500);
                giftBuffers.set(gifterName, { count: 1, tier: String(data.tier ?? '1000'), timer });
                return;
             }
          }

          // Prevent double-counting individual subs that SE flags natively
          if ((data.isCommunityGift || data.playedAsCommunityGift) && !isCommunityEvent) {
             OverlayLogger.overlay(`Ignoring individual community gift event for ${username}`);
             return;
          }

          const tierPrices: Record<string, number> = {
            '1000': 4.99, 'prime': 4.99,
            '2000': 9.99,
            '3000': 24.99,
          };
          const tier = String(data.tier ?? '1000');
          const tierPrice = tierPrices[tier] ?? 4.99;
          const splitPercent = 0.5; // Forced to 50% revenue split per user request (instead of relying on settings)
          
          let subMultiplier = 1;

          let displayUsername = username;
          if (isGift && data.sender) {
             displayUsername = data.sender;
          }
          
          // For gifted subs, check multiple fields where SE might store the total quantity
          if (isGift) {
             const potentialFields = [data.amount, data.quantity, data.count, data.giftedCount, data.bulkAmount];
             for (const field of potentialFields) {
                if (field !== undefined && field !== null) {
                   const parsed = typeof field === 'number' ? field : parseInt(field);
                   if (!isNaN(parsed) && parsed > 1) {
                      subMultiplier = parsed;
                      break;
                   }
                }
             }
          }
          
          // Wait, if it's not a gift, data.amount might be the months resubbed. We don't multiply revenue by months.
          
          amount = parseFloat((tierPrice * splitPercent * subMultiplier).toFixed(2));
          const tierLabel = tier === 'prime' ? 'Prime' : `Tier ${parseInt(tier) / 1000}`;
          
          let alertText = tierLabel;
          let actionText = 'SUBSCRIBED';
          let icon = '⭐';

          if (isGift) {
            if (subMultiplier > 1) {
              alertText = `Gifted ${subMultiplier} Subs`;
              actionText = 'GIFTED SUBS';
              icon = '🎁';
            } else {
              alertText = `Gifted a Sub`;
              actionText = 'GIFTED SUB';
              icon = '🎁';
            }
          }

          OverlayLogger.overlay(`SE Sub: ${alertText} = $${amount} from ${displayUsername}`);
          showDonoToast(displayUsername, alertText, actionText, icon);
          subCount = subMultiplier;
          sourceType = 'sub';
          eventUsername = displayUsername;
        }

        if (amount !== null && amount > 0) {
          // Trigger showing all active donation goals for their respective auto-hide durations
          const currentGoals = currentSettings.donationGoals ?? [];
          const now = Date.now();
          const newExpiries: Record<string, number> = {};
          currentGoals.forEach(g => {
            const duration = g.duration || 0;
            if (duration > 0) {
              newExpiries[g.id] = now + duration * 60 * 1000;
            }
          });
          setGoalExpiryTimestamps(prev => ({ ...prev, ...newExpiries }));

          // Always use fresh token from ref — closure token may be stale if settings were re-saved
          const freshToken = seSettingsRef.current.streamElementsToken || token;
          fetch('/api/record-donation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amount,
              token: freshToken,
              eventId: dedupKey,
              username: eventUsername,
              sourceType,
              clientDate: new Date().toLocaleDateString('en-CA'),
            })
          }).then(async res => {
            if (!res.ok) {
              const body = await res.text().catch(() => '(no body)');
              OverlayLogger.error(`record-donation failed HTTP ${res.status}:`, body);
            } else {
              OverlayLogger.overlay(`record-donation OK: $${amount} applied to goals`);
              const json = await res.json().catch(() => null);
              if (json?.countdownState) {
                seSettingsRef.current = { ...seSettingsRef.current, ...json.countdownState };
                setSettings(prev => ({ ...prev, ...json.countdownState }));
              }
            }
          }).catch(err => {
            OverlayLogger.error('Failed to reach record-donation API:', err);
          });
        }

        if (subCount > 0) {
          lastSubEventTimeRef.current = Date.now();
          const freshToken = seSettingsRef.current.streamElementsToken || token;
          const clientDate = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD local time
          fetch('/api/record-sub', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ count: subCount, token: freshToken, eventId: dedupKey, clientDate, username: eventUsername })
          }).then(async res => {
            if (!res.ok) {
              const body = await res.text().catch(() => '(no body)');
              OverlayLogger.error(`record-sub failed HTTP ${res.status}:`, body);
            } else {
              lastSubEventTimeRef.current = Date.now();
              OverlayLogger.overlay(`record-sub OK: ${subCount} sub(s) applied to goals`);
              const json = await res.json().catch(() => null);
              if (json) {
                const subCountdownPatch = json.countdownState || {};
                seSettingsRef.current = {
                  ...seSettingsRef.current,
                  ...(typeof json.totalSubCurrent === 'number' ? { totalSubCurrent: json.totalSubCurrent } : {}),
                  ...(typeof json.dailySubCurrent === 'number' ? { dailySubCurrent: json.dailySubCurrent } : {}),
                  dailySubLastReset: clientDate,
                  ...subCountdownPatch,
                };
                setSettings(prev => ({
                  ...prev,
                  ...(typeof json.totalSubCurrent === 'number' ? { totalSubCurrent: json.totalSubCurrent } : {}),
                  ...(typeof json.dailySubCurrent === 'number' ? { dailySubCurrent: json.dailySubCurrent } : {}),
                  dailySubLastReset: clientDate,
                  ...subCountdownPatch,
                }));
              }
            }
          }).catch(err => {
            OverlayLogger.error('Failed to reach record-sub API:', err);
          });
        }
      };

      socket.on('event', handleSEEvent);
      socket.on('event:test', handleSEEvent);
      socket.on('event:const', handleSEEvent);
      socket.on('message', handleSEEvent);
      socket.on('chat:message', handleSEEvent);

      socket.on('disconnect', () => {
        OverlayLogger.overlay('Disconnected from StreamElements');
        seSocketRef.current = null; // Allow reconnect on next effect run
      });
    }).catch(err => {
      OverlayLogger.error('Failed to load socket.io-client:', err);
    });

    // Cleanup only on unmount or when token/enabled actually changes
    return () => {
      if (seSocketRef.current) {
        seSocketRef.current.disconnect();
        seSocketRef.current = null;
      }
    };
  }, [settings.streamElementsEnabled, settings.streamElementsToken]);
  // Note: twitchRevenueSplit intentionally excluded — read via seSettingsRef to avoid socket rebuild

  // Direct periodic sync from Twitch API when Twitch integration is enabled
  useEffect(() => {
    const token = settings.twitchToken;
    const broadcasterId = settings.twitchBroadcasterId;
    if (!token || !broadcasterId) return;

    const clientId = API_KEYS.TWITCH_CLIENT_ID;

    const syncTwitchSubs = async () => {
      try {
        const data = await fetchTwitchSubPoints(broadcasterId, token, clientId);
        const liveSubTotal = typeof data.total === 'number' ? data.total : (data.points ?? 0);
        const prevTotal = seSettingsRef.current.totalSubCurrent ?? 0;
        if (typeof liveSubTotal === 'number' && prevTotal !== liveSubTotal) {
          // Avoid false downward correction if Twitch Helix briefly lags right after a live SE sub event
          if (liveSubTotal < prevTotal && Date.now() - lastSubEventTimeRef.current < 15000) {
            OverlayLogger.overlay(`Skipping downward Twitch sub sync (${prevTotal} -> ${liveSubTotal}) shortly after live sub event`);
            return;
          }
          const reconciledTodos = liveSubTotal < prevTotal
            ? reconcileTodoBaselinesOnTotalDrop(seSettingsRef.current.todos, prevTotal, liveSubTotal)
            : null;
          OverlayLogger.overlay(`Directly syncing Total Subs from Twitch API: ${liveSubTotal}`);
          seSettingsRef.current = {
            ...seSettingsRef.current,
            totalSubCurrent: liveSubTotal,
            ...(reconciledTodos ? { todos: reconciledTodos } : {}),
          };
          setSettings(prev => {
            const prevStateTotal = prev.totalSubCurrent ?? prevTotal;
            const stateReconciled = liveSubTotal < prevStateTotal
              ? reconcileTodoBaselinesOnTotalDrop(prev.todos, prevStateTotal, liveSubTotal)
              : null;
            return {
              ...prev,
              totalSubCurrent: liveSubTotal,
              ...(stateReconciled ? { todos: stateReconciled } : {}),
            };
          });
          fetch('/api/save-settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ settings: { totalSubCurrent: liveSubTotal } })
          }).catch(err => OverlayLogger.error('Failed to save Twitch sub total to KV:', err));
        }
      } catch (err) {
        OverlayLogger.error('Failed to sync Twitch subs in overlay:', err);
      }
    };

    syncTwitchSubs();
    const pollMs = (settings.twitchSyncInterval && settings.twitchSyncInterval >= 5) 
      ? settings.twitchSyncInterval * 1000 
      : 60000;
    const interval = setInterval(syncTwitchSubs, pollMs);
    return () => clearInterval(interval);
  }, [settings.twitchToken, settings.twitchBroadcasterId, settings.twitchSyncInterval]);

  const lastLoggedStateRef = useRef<{ isStreaming?: boolean; isRecording?: boolean; currentScene?: string; lastHealthLogTime?: number; lastDroppedFrames?: number }>({});
  const lastSeenTwitchTitleRef = useRef<string>('');
  const lastYoutubeSyncCallRef = useRef<number>(0);

  const triggerYoutubeTitleSync = useCallback(async (source: string, hintedTitle?: string): Promise<{ success?: boolean; noBroadcast?: boolean }> => {
    const cfg = seSettingsRef.current;
    if (!cfg?.youtubeTitleSyncEnabled || !cfg?.youtubeConnected) {
      return {};
    }
    const now = Date.now();
    // Avoid overlapping rapid-fire sync calls within 3s unless a new distinct title arrived
    if (now - lastYoutubeSyncCallRef.current < 3000 && (!hintedTitle || hintedTitle === lastSeenTwitchTitleRef.current)) {
      return {};
    }
    lastYoutubeSyncCallRef.current = now;
    if (hintedTitle) {
      lastSeenTwitchTitleRef.current = hintedTitle;
    }

    try {
      const res = await fetch('/api/youtube/sync-title', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trigger: source }),
      });
      const data = await res.json().catch(() => ({}));
      if (data?.success && !data?.skipped) {
        OverlayLogger.overlay(`[youtube-sync] Updated YouTube title via ${source}: "${data.title}"`);
      } else if (data?.noBroadcast) {
        OverlayLogger.overlay(`[youtube-sync] Waiting for active YouTube broadcast (${source})`);
      }
      return data || {};
    } catch (err) {
      OverlayLogger.warn('[youtube-sync] Request failed:', err);
      return {};
    }
  }, []);

  const triggerYoutubeTitleSyncRef = useRef(triggerYoutubeTitleSync);
  useEffect(() => {
    triggerYoutubeTitleSyncRef.current = triggerYoutubeTitleSync;
  }, [triggerYoutubeTitleSync]);

  // Twitch EventSub WebSocket Listener for Outgoing Raids (channel.raid) + Live Title Changes (channel.update)
  useEffect(() => {
    const token = settings.twitchToken;
    const broadcasterId = settings.twitchBroadcasterId;
    if (!token || !broadcasterId) return;
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('preview') === '1') {
      return;
    }

    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
    let isCleanedUp = false;

    const clientId = (settings.twitchClientId || API_KEYS.TWITCH_CLIENT_ID || '').trim();

    const connectEventSub = (url = 'wss://eventsub.wss.twitch.tv/ws') => {
      if (isCleanedUp) return;

      try {
        ws = new WebSocket(url);
      } catch (err) {
        OverlayLogger.warn('[twitch-eventsub] EventSub WebSocket init failed:', err);
        return;
      }

      ws.onmessage = async (event) => {
        if (isCleanedUp) return;
        try {
          const data = JSON.parse(String(event.data || '{}'));
          const msgType = data?.metadata?.message_type;

          if (msgType === 'session_welcome') {
            const sessionId = data?.payload?.session?.id;
            if (!sessionId) return;

            const subscribeEventSub = (type: string, version: string, condition: Record<string, string>) =>
              fetch('https://api.twitch.tv/helix/eventsub/subscriptions', {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${token}`,
                  'Client-Id': clientId,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  type,
                  version,
                  condition,
                  transport: { method: 'websocket', session_id: sessionId },
                }),
              });

            const [raidRes, updateRes] = await Promise.allSettled([
              subscribeEventSub('channel.raid', '1', { from_broadcaster_user_id: String(broadcasterId) }),
              subscribeEventSub('channel.update', '2', { broadcaster_user_id: String(broadcasterId) }),
            ]);

            if (raidRes.status === 'fulfilled' && (raidRes.value.ok || raidRes.value.status === 409)) {
              OverlayLogger.overlay(`[twitch-raid] EventSub subscribed to outgoing raids (from_broadcaster_user_id=${broadcasterId})`);
            }
            if (updateRes.status === 'fulfilled' && (updateRes.value.ok || updateRes.value.status === 409)) {
              OverlayLogger.overlay(`[youtube-sync] EventSub subscribed to Twitch channel.update (${broadcasterId})`);
            }
          } else if (msgType === 'notification' && data?.metadata?.subscription_type === 'channel.raid') {
            const ev = data?.payload?.event;
            const fromId = String(ev?.from_broadcaster_user_id || '');
            const toId = String(ev?.to_broadcaster_user_id || '');
            // Strictly verify WE are the raiding channel (from_broadcaster_user_id === broadcasterId)
            if (fromId === String(broadcasterId) && toId && toId !== String(broadcasterId)) {
              const targetUser = ev?.to_broadcaster_user_name || ev?.to_broadcaster_user_login || undefined;
              OverlayLogger.overlay(`[twitch-raid] EventSub outgoing raid confirmed: ${ev?.from_broadcaster_user_login} -> ${targetUser} (${ev?.viewers ?? 0} viewers)`);
              await handleAutoStopStreamOnRaidRef.current?.(targetUser);
            }
          } else if (msgType === 'notification' && data?.metadata?.subscription_type === 'channel.update') {
            const ev = data?.payload?.event;
            const updatedBroadcasterId = String(ev?.broadcaster_user_id || '');
            const updatedTitle = typeof ev?.title === 'string' ? ev.title.trim() : '';
            if (updatedBroadcasterId === String(broadcasterId) && updatedTitle) {
              OverlayLogger.overlay(`[youtube-sync] Twitch channel.update detected: "${updatedTitle}"`);
              if (seSettingsRef.current.youtubeTitleSyncEnabled && seSettingsRef.current.youtubeConnected) {
                await triggerYoutubeTitleSync('eventsub_channel_update', updatedTitle);
              } else {
                lastSeenTwitchTitleRef.current = updatedTitle;
              }
            }
          } else if (msgType === 'session_reconnect') {
            const reconnectUrl = data?.payload?.session?.reconnect_url;
            if (reconnectUrl) {
              const oldWs = ws;
              connectEventSub(reconnectUrl);
              setTimeout(() => {
                try { oldWs?.close(); } catch {}
              }, 2000);
            }
          }
        } catch (err) {
          OverlayLogger.warn('[twitch-eventsub] EventSub message parse error:', err);
        }
      };

      ws.onclose = () => {
        if (isCleanedUp) return;
        reconnectTimer = setTimeout(() => connectEventSub(), 10000);
      };

      ws.onerror = () => {
        try { ws?.close(); } catch {}
      };
    };

    connectEventSub();

    // Lightweight client-side Twitch Helix title safety check (0 Vercel CPU unless title actually changes)
    const checkTwitchTitleFallback = async () => {
      if (isCleanedUp) return;
      const cfg = seSettingsRef.current;
      if (!cfg?.youtubeTitleSyncEnabled || !cfg?.youtubeConnected) return;
      try {
        const res = await fetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(broadcasterId)}`, {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Client-Id': clientId,
          },
        });
        if (!res.ok) return;
        const json = await res.json().catch(() => null);
        const liveTitle = typeof json?.data?.[0]?.title === 'string' ? json.data[0].title.trim() : '';
        if (liveTitle && liveTitle !== lastSeenTwitchTitleRef.current) {
          await triggerYoutubeTitleSync('helix_poll', liveTitle);
        }
      } catch {}
    };

    fallbackPollTimer = setInterval(checkTwitchTitleFallback, 90000);

    return () => {
      isCleanedUp = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (fallbackPollTimer) clearInterval(fallbackPollTimer);
      try { ws?.close(); } catch {}
    };
  }, [settings.twitchToken, settings.twitchBroadcasterId, settings.twitchClientId, triggerYoutubeTitleSync]);

  // Direct Twitch IRC Chat Listener for !so & !shoutout commands
  // Connects via Twitch WebSocket IRC (wss://irc-ws.chat.twitch.tv:443) using anonymous access
  useEffect(() => {
    // Channel name from logged-in Twitch user
    const channelName = (settings.twitchUsername || '').toLowerCase().trim();
    if (!channelName) return;

    let ws: WebSocket | null = null;
    let isCleanedUp = false;

    const connectIRC = () => {
      if (isCleanedUp) return;

      OverlayLogger.overlay(`Connecting to Twitch IRC Chat for channel #${channelName}...`);
      try {
        ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
      } catch (e) {
        OverlayLogger.warn('WebSocket init failed:', e);
        return;
      }

      ws.onopen = () => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        const anonNick = `justinfan${Math.floor(10000 + Math.random() * 90000)}`;
        ws.send(`NICK ${anonNick}`);
        ws.send(`JOIN #${channelName}`);
        OverlayLogger.overlay(`Connected to Twitch Chat! Joined #${channelName} as ${anonNick}`);
      };

      ws.onmessage = (event) => {
        const raw = String(event.data || '');

        // Handle PING keeping connection alive
        if (raw.startsWith('PING')) {
          ws?.send('PONG :tmi.twitch.tv');
          return;
        }

        // Handle Auto-Stop Stream on Outgoing Twitch Raid (ONLY when broadcaster raids another channel)
        const handleAutoStopStreamOnRaid = async (targetUser?: string) => {
          const normalizedTarget = (targetUser || '').trim().replace(/^@/, '').toLowerCase();
          if (normalizedTarget && channelName && normalizedTarget === channelName) {
            OverlayLogger.overlay(`[twitch-raid] Ignoring raid event targeting own channel (@${normalizedTarget}).`);
            return;
          }
          if (seSettingsRef.current?.obsAutoStopStreamOnRaid !== true) {
            OverlayLogger.overlay('[twitch-raid] Outgoing raid detected, but obsAutoStopStreamOnRaid is disabled in settings.');
            return;
          }
          const now = Date.now();
          if (now - lastRaidAutoStopTimeRef.current < 60000) {
            OverlayLogger.overlay('[twitch-raid] Auto-stop stream sequence already triggered within 60s, skipping duplicate.');
            return;
          }
          lastRaidAutoStopTimeRef.current = now;

          OverlayLogger.overlay(`[twitch-raid] 🚀 Outgoing raid detected${targetUser ? ` to @${targetUser}` : ''}! Initiating auto-stop sequence.`);
          appendObsLog('warn', `[twitch-raid] Auto-stopping stream for outgoing raid${targetUser ? ` to @${targetUser}` : ''}...`);

          // 1. Post Custom Ending Chat Message if enabled
          if (seSettingsRef.current?.obsEndingChatMessageEnabled && seSettingsRef.current?.obsEndingChatMessage) {
            const endMsg = seSettingsRef.current.obsEndingChatMessage.trim();
            if (endMsg) {
              fetch('/api/twitch-announcement', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message: endMsg, dedupKey: 'raid_end_stream' })
              }).catch(() => {});
            }
          }

          // 2. Switch to Ending Scene in OBS
          const endingScene = seSettingsRef.current?.obsEndingSceneName || 'ending';
          let switchedScene = false;
          if (localObsRef.current) {
            switchedScene = await safeObsSwitchScene(localObsRef.current, endingScene).catch(() => false);
          }
          if (!switchedScene) {
            try {
              switchedScene = await withTempObsConnection(
                OBSWebSocket,
                {
                  url: seSettingsRef.current?.obsWebsocketUrl,
                  port: seSettingsRef.current?.obsWebsocketPort || 4455,
                  password: seSettingsRef.current?.obsWebsocketPassword || '',
                  timeoutMs: 2500
                },
                (tempObs) => safeObsSwitchScene(tempObs, endingScene)
              );
            } catch {}
          }
          if (!switchedScene) {
            fetch('/api/obs-switch-scene', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sceneName: endingScene })
            }).catch(() => {});
          }

          // 3. 4-second delay matching NOALBS to allow viewer raid transfer
          await new Promise(r => setTimeout(r, 4000));

          // 4. Stop OBS Stream
          let stoppedStream = false;
          if (localObsRef.current) {
            stoppedStream = await safeObsStreamControl(localObsRef.current, 'stop').catch(() => false);
          }
          if (!stoppedStream) {
            try {
              stoppedStream = await withTempObsConnection(
                OBSWebSocket,
                {
                  url: seSettingsRef.current?.obsWebsocketUrl,
                  port: seSettingsRef.current?.obsWebsocketPort || 4455,
                  password: seSettingsRef.current?.obsWebsocketPassword || '',
                  timeoutMs: 2500
                },
                (tempObs) => safeObsStreamControl(tempObs, 'stop')
              );
            } catch {}
          }
          if (!stoppedStream) {
            fetch('/api/obs-stream-control', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'stop',
                obsUrl: seSettingsRef.current?.obsWebsocketUrl,
                obsPassword: seSettingsRef.current?.obsWebsocketPassword
              })
            }).catch(() => {});
          }
          appendObsLog('success', `[twitch-raid] ✅ Stream stopped automatically for outgoing raid${targetUser ? ` to @${targetUser}` : ''}.`);
        };
        handleAutoStopStreamOnRaidRef.current = handleAutoStopStreamOnRaid;

        // Handle USERNOTICE (Twitch Incoming Raids) — NEVER stop stream when someone raids us!
        if (raw.includes('USERNOTICE') && raw.includes('msg-id=raid')) {
          const raiderMatch = raw.match(/msg-param-displayName=([^; ]+)/) || raw.match(/msg-param-login=([^; ]+)/);
          const raiderUser = raiderMatch ? raiderMatch[1] : 'unknown';
          OverlayLogger.overlay(`[twitch-raid] Incoming raid from @${raiderUser} detected — ignoring for auto-stop (outgoing raids only).`);
        }

        // Handle HOSTTARGET (Twitch outgoing host/raid target from our channel to another channel)
        if (raw.includes(`HOSTTARGET #${channelName} :`)) {
          const hostMatch = raw.match(new RegExp(`HOSTTARGET #${channelName} :([a-zA-Z0-9_]+)`, 'i'));
          const targetUser = hostMatch ? hostMatch[1] : undefined;
          if (targetUser && targetUser !== '-' && targetUser.toLowerCase() !== channelName) {
            handleAutoStopStreamOnRaid(targetUser);
          }
        }

        // Parse Twitch IRC PRIVMSG
        if (raw.includes('PRIVMSG')) {
          const match = raw.match(/PRIVMSG #[^ ]+ :(.*)/);
          if (match && match[1]) {
            const chatText = match[1].trim();
            const lowerText = chatText.toLowerCase().trim();

            // Permission check
            const permBroadcaster = seSettingsRef.current.shoutoutPermBroadcaster ?? true;
            const permMods = seSettingsRef.current.shoutoutPermMods ?? true;
            const permVips = seSettingsRef.current.shoutoutPermVips ?? false;
            const permEveryone = seSettingsRef.current.shoutoutPermEveryone ?? false;

            const userMatch = raw.match(/:([^!]+)![^@]+@/);
            const senderUser = userMatch ? userMatch[1].toLowerCase() : '';
            const msgIdMatch = raw.match(/id=([^; ]+)/);
            const msgId = msgIdMatch ? msgIdMatch[1] : undefined;
            const displayNameMatch = raw.match(/display-name=([^; ]+)/);
            const senderDisplayName = displayNameMatch && displayNameMatch[1] ? displayNameMatch[1] : senderUser;

            const isBroadcaster = /badges=[^;]*broadcaster\//i.test(raw) || (channelName && senderUser === channelName);
            const isMod = raw.includes('mod=1') || /badges=[^;]*moderator\//i.test(raw);
            const isVip = /badges=[^;]*vip\//i.test(raw);

            const isAllowed = permEveryone ||
              (permBroadcaster && isBroadcaster) ||
              (permMods && isMod) ||
              (permVips && isVip);

            // Send direct Twitch Chat message/reply respecting the streamer's configured Reply mode
            const sendChatReply = (message: string, options?: { replyId?: string; color?: 'primary' | 'green' | 'orange' }) => {
              const broadcasterId = seSettingsRef.current.twitchBroadcasterId;
              const token = seSettingsRef.current.twitchToken;
              const clientId = API_KEYS.TWITCH_CLIENT_ID;
              const replyMode = (seSettingsRef.current.obsReplyMode || 'Reply').trim().toLowerCase();

              let finalMessage = message;
              let finalReplyParentId: string | undefined = undefined;

              if (replyMode === 'reply') {
                finalReplyParentId = options?.replyId || msgId;
              } else if (replyMode === 'mention') {
                finalReplyParentId = undefined;
                const mentionTag = `@${senderDisplayName || senderUser}`;
                if (!finalMessage.toLowerCase().includes(mentionTag.toLowerCase())) {
                  finalMessage = `${mentionTag} ${finalMessage}`;
                }
              } else if (replyMode === 'plain') {
                finalReplyParentId = undefined;
                // Strip leading @username mention if present (e.g. "🎬 @Lazesk, creating stream clip..." -> "🎬 Creating stream clip...")
                finalMessage = finalMessage.replace(/^([\p{Emoji}\u2000-\u3300]\s*)@\S+[:,]?\s*/u, '$1');
                finalMessage = finalMessage.replace(/^@\S+[:,]?\s*/, '');
              }

              fetch('/api/twitch-announcement', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  broadcasterId,
                  token,
                  clientId,
                  message: finalMessage,
                  replyParentMessageId: finalReplyParentId,
                  replyMode,
                  color: options?.color || 'primary',
                  asAnnouncement: false
                })
              }).then(async res => {
                const data = await res.json().catch(() => null);
                if (!res.ok || (data && !data.success)) {
                  OverlayLogger.error('Twitch chat reply API error:', data || res.statusText);
                }
              }).catch(err => OverlayLogger.error('Failed to post Twitch chat reply:', err));
            };

            // Helper to check command rate limiting & calculate remaining cooldown
            const getCommandCooldownRemaining = (cmdKey: string, cooldownMs = 6000): number => {
              const now = Date.now();
              const last = lastCommandExecRef.current[cmdKey] || 0;
              const elapsed = now - last;
              if (elapsed < cooldownMs) {
                return cooldownMs - elapsed;
              }
              return 0;
            };

            const markCommandExecuted = (cmdKey: string) => {
              lastCommandExecRef.current[cmdKey] = Date.now();
            };

            const clearCommandCooldown = (cmdKey: string) => {
              delete lastCommandExecRef.current[cmdKey];
            };

            const formatDurationShort = (ms: number): string => {
              const totalSec = Math.ceil(ms / 1000);
              if (totalSec >= 60) {
                const mins = Math.floor(totalSec / 60);
                const secs = totalSec % 60;
                return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
              }
              return `${totalSec}s`;
            };

            const isCommandRateLimited = (cmdKey: string, cooldownMs = 6000) => {
              const remaining = getCommandCooldownRemaining(cmdKey, cooldownMs);
              if (remaining > 0) {
                return true;
              }
              markCommandExecuted(cmdKey);
              return false;
            };

            // Execute OBS Stream Action (!start or !end)
            const executeObsStreamAction = async (action: 'start' | 'stop') => {
              if (seSettingsRef.current?.obsStreamCommandsEnabled !== true) {
                OverlayLogger.overlay(`Twitch IRC executeObsStreamAction ignored (obsStreamCommandsEnabled is disabled)`);
                return;
              }
              if (isCommandRateLimited(action, 6000)) {
                OverlayLogger.overlay(`Twitch IRC !${action} ignored due to cooldown`);
                return;
              }
              OverlayLogger.overlay(`Twitch IRC executing stream action: ${action}`);
              let success = false;
              let errorMsg = '';

              // Step 1: Direct call via existing local OBS WebSocket instance
              if (localObsRef.current) {
                success = await safeObsStreamControl(localObsRef.current, action);
              }

              // Step 2: On-demand local WebSocket connection if localObsRef was not active
              if (!success) {
                try {
                  success = await withTempObsConnection(
                    OBSWebSocket,
                    {
                      url: seSettingsRef.current.obsWebsocketUrl,
                      port: seSettingsRef.current.obsWebsocketPort || 4455,
                      password: seSettingsRef.current.obsWebsocketPassword || '',
                      timeoutMs: 2500
                    },
                    (tempObs) => safeObsStreamControl(tempObs, action)
                  );
                } catch (connErr: any) {
                  errorMsg = formatObsError(connErr);
                }
              }

              // Step 3: Fallback to server API route if local connections fail
              if (!success) {
                try {
                  const res = await fetch('/api/obs-stream-control', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      action,
                      obsUrl: seSettingsRef.current.obsWebsocketUrl,
                      obsPassword: seSettingsRef.current.obsWebsocketPassword
                    })
                  });
                  const data = await res.json();
                  if (data.success) {
                    success = true;
                  } else {
                    errorMsg = data.error || 'Failed to control stream';
                  }
                } catch (apiErr: any) {
                  errorMsg = apiErr?.message || String(apiErr);
                }
              }

              // Step 4: Send direct reply message back to Twitch chat
              const customEndMsg = (seSettingsRef.current?.obsEndingChatMessageEnabled && seSettingsRef.current?.obsEndingChatMessage)
                ? seSettingsRef.current.obsEndingChatMessage.trim()
                : '🔴 OBS Stream Ended! 🛑';
              const replyMsg = action === 'start'
                ? (success ? '▶ OBS Stream Started! 🚀' : `❌ Failed to start stream: ${errorMsg || 'Could not connect to OBS WebSocket'}`)
                : (success ? customEndMsg : `❌ Failed to stop stream: ${errorMsg || 'Could not connect to OBS WebSocket'}`);

              sendChatReply(replyMsg, { color: success ? 'primary' : 'orange' });
            };

            // Helper to get command configuration (enabled status, role permission, and matched name)
            const getCommandConfig = (
              cmdOrAlias: string,
              defaultRole: 'Admins' | 'Moderators' | 'Everyone' = 'Everyone'
            ): { enabled: boolean; allowed: boolean; role: 'Admins' | 'Moderators' | 'Everyone'; name: string } => {
              const list: any[] = seSettingsRef.current?.noalbsCommandsList || [];
              const rawCmd = cmdOrAlias.startsWith('!') ? cmdOrAlias.toLowerCase() : `!${cmdOrAlias.toLowerCase()}`;
              const cmdId = cmdOrAlias.replace(/^!/, '').toLowerCase();

              const cfg = list.find((c: any) => {
                if (c.id?.toLowerCase() === cmdId) return true;
                if (c.name?.toLowerCase() === rawCmd) return true;
                if (Array.isArray(c.aliases) && c.aliases.some((a: string) => a.toLowerCase() === rawCmd)) return true;
                return false;
              });

              const enabled = cfg ? cfg.enabled !== false : true;
              const role: 'Admins' | 'Moderators' | 'Everyone' = cfg?.role || cfg?.defaultRole || defaultRole;
              const name = cfg?.name || rawCmd;

              if (!enabled) {
                return { enabled: false, allowed: false, role, name };
              }

              if (role === 'Admins') {
                return { enabled: true, allowed: Boolean(isBroadcaster), role, name };
              }
              if (role === 'Moderators') {
                if (seSettingsRef.current?.obsCommandsModEnabled === false && !isBroadcaster) {
                  return { enabled: true, allowed: false, role, name };
                }
                return { enabled: true, allowed: Boolean(isBroadcaster || isMod), role, name };
              }
              // Everyone
              if (seSettingsRef.current?.obsCommandsPublicEnabled === false && !isBroadcaster && !isMod) {
                return { enabled: true, allowed: false, role, name };
              }
              return { enabled: true, allowed: true, role, name };
            };

            // Helper to send permission error reply
            const sendPermError = (cmdName: string, role: 'Admins' | 'Moderators' | 'Everyone' = 'Admins') => {
              const roleLabel = role === 'Admins' ? 'Broadcaster (Admin)' : 'Moderator or Broadcaster';
              sendChatReply(`⚠️ Command ${cmdName.startsWith('!') ? cmdName : `!${cmdName}`} ignored: Requires ${roleLabel} permission.`, { color: 'orange' });
            };

            // Helper to send command disabled notification
            const sendDisabledNotice = (cmdName: string) => {
              sendChatReply(`⚠️ Command ${cmdName.startsWith('!') ? cmdName : `!${cmdName}`} is currently disabled in switcher settings.`, { color: 'orange' });
            };

            // Command: !start / !startstream / !golive
            if (lowerText === '!start' || lowerText.startsWith('!start ') || lowerText === '!startstream' || lowerText === '!golive') {
              const cmdCfg = getCommandConfig('start', 'Admins');
              if (seSettingsRef.current.obsStreamCommandsEnabled !== true || !cmdCfg.enabled) {
                OverlayLogger.overlay(`Twitch IRC !start command ignored (disabled in settings)`);
                sendDisabledNotice('start');
                return;
              }
              if (!cmdCfg.allowed) {
                OverlayLogger.overlay(`Twitch IRC !start command ignored (user lacks ${cmdCfg.role} permission)`);
                sendPermError('start', cmdCfg.role);
                return;
              }
              executeObsStreamAction('start');
              return;
            }

            // Command: !end / !endstream / !stopstream / !stop
            if (lowerText === '!end' || lowerText.startsWith('!end ') || lowerText === '!endstream' || lowerText === '!stopstream' || lowerText === '!stop') {
              const cmdCfg = getCommandConfig('stop', 'Admins');
              if (seSettingsRef.current.obsStreamCommandsEnabled !== true || !cmdCfg.enabled) {
                OverlayLogger.overlay(`Twitch IRC !end command ignored (disabled in settings)`);
                sendDisabledNotice('end');
                return;
              }
              if (!cmdCfg.allowed) {
                OverlayLogger.overlay(`Twitch IRC !end command ignored (user lacks ${cmdCfg.role} permission)`);
                sendPermError('end', cmdCfg.role);
                return;
              }
              executeObsStreamAction('stop');
              return;
            }

            // Command: !autostop [on|off] (NOALBS Auto-Stop Stream on Outgoing Raid toggle)
            if (lowerText === '!autostop' || lowerText.startsWith('!autostop ')) {
              const cmdCfg = getCommandConfig('autostop', 'Moderators');
              if (!cmdCfg.allowed) {
                sendPermError('autostop', cmdCfg.role);
                return;
              }
              const parts = lowerText.split(/\s+/);
              const arg = parts[1];
              let newEnabled = Boolean(seSettingsRef.current.obsAutoStopStreamOnRaid);
              if (arg === 'on' || arg === 'enable' || arg === 'true' || arg === '1') {
                newEnabled = true;
              } else if (arg === 'off' || arg === 'disable' || arg === 'false' || arg === '0') {
                newEnabled = false;
              } else {
                newEnabled = !newEnabled;
              }
              seSettingsRef.current.obsAutoStopStreamOnRaid = newEnabled;
              fetch('/api/save-settings', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ obsAutoStopStreamOnRaid: newEnabled })
              }).catch(() => {});
              sendChatReply(`🛑 Auto-stop stream on outgoing raid is now ${newEnabled ? 'ENABLED ✅' : 'DISABLED ❌'}.`, { color: newEnabled ? 'green' : 'orange' });
              return;
            }

            // Command: !raid <channel> (Trigger outgoing raid with auto-stop stream)
            if (lowerText.startsWith('!raid ') || lowerText.startsWith('/raid ')) {
              const cmdCfg = getCommandConfig('raid', 'Moderators');
              if (!cmdCfg.allowed) {
                sendPermError('raid', cmdCfg.role);
                return;
              }
              const target = chatText.replace(/^[/!]raid\s+/i, '').trim().replace(/^@/, '').split(/\s+/)[0];
              if (target && target.toLowerCase() !== channelName && seSettingsRef.current.obsAutoStopStreamOnRaid) {
                handleAutoStopStreamOnRaid(target);
              }
              return;
            }

            // Command: !fix / !f (NOALBS In-Place Source & Belabox Reconnect, ZERO scene switch!)
            if (lowerText === '!fix' || lowerText.startsWith('!fix ') || lowerText === '!f') {
              const cmdCfg = getCommandConfig('fix', 'Moderators');
              if (seSettingsRef.current?.obsStreamCommandsEnabled === false || !cmdCfg.enabled) {
                OverlayLogger.overlay(`Twitch IRC !fix command ignored (disabled in settings)`);
                sendDisabledNotice('fix');
                return;
              }
              if (!cmdCfg.allowed) {
                OverlayLogger.overlay(`Twitch IRC !fix command ignored (user lacks ${cmdCfg.role} permission)`);
                sendPermError('fix', cmdCfg.role);
                return;
              }
              if (isCommandRateLimited('fix', 4000)) {
                OverlayLogger.overlay('Twitch IRC !fix ignored due to cooldown');
                return;
              }

              const liveScene = seSettingsRef.current.obsLiveSceneName || 'live';
              OverlayLogger.overlay(`Twitch IRC executing !fix command (reconnecting stream sources on active scene "${liveScene}")`);

              (async () => {
                let fixRes: any = { success: false, sources: [] };
                const fixOpts = { streamSourceName: seSettingsRef.current?.ristObsSourceName || undefined };
                if (localObsRef.current) {
                  try {
                    fixRes = await safeObsFixFeed(localObsRef.current, liveScene, fixOpts);
                  } catch (err: any) {
                    fixRes = { success: false, error: err?.message || String(err) };
                  }
                }

                // If not successful via active instance, try on-demand connection with full URL fallback
                if (!fixRes.success) {
                  try {
                    fixRes = await withTempObsConnection(
                      OBSWebSocket,
                      {
                        url: seSettingsRef.current.obsWebsocketUrl,
                        port: seSettingsRef.current.obsWebsocketPort || 4455,
                        password: seSettingsRef.current.obsWebsocketPassword || '',
                        timeoutMs: 2500
                      },
                      (tempObs) => safeObsFixFeed(tempObs, liveScene, fixOpts)
                    );
                  } catch (connErr: any) {
                    OverlayLogger.warn(`On-demand OBS !fix connection failed: ${formatObsError(connErr)}`);
                  }
                }

                // If still not executed locally, dispatch cloud signal via /api/noalbs/command so local dashboard/OBS picks it up
                if (!fixRes.success) {
                  try {
                    const res = await fetch('/api/noalbs/command', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ command: '!fix', user: senderUser, isMod, isBroadcaster })
                    });
                    const data = await res.json();
                    if (data.success) {
                      fixRes = {
                        success: true,
                        sources: data.sources || [],
                        scene: data.scene || liveScene,
                        message: data.message
                      };
                    } else if (data.error) {
                      fixRes = { success: false, error: data.error };
                    }
                  } catch (cloudErr: any) {
                    OverlayLogger.warn(`Cloud !fix relay failed: ${cloudErr?.message}`);
                  }
                }

                if (fixRes.success) {
                  if (fixRes.sources && fixRes.sources.length > 0) {
                    sendChatReply(`🔧 @${senderDisplayName || senderUser}, reconnecting ${fixRes.sources.join(', ')}`);
                  } else {
                    sendChatReply(`ℹ @${senderDisplayName || senderUser}, ${fixRes.message || `nothing to fix: no stream source found on ${fixRes.scene || liveScene}`}`);
                  }
                } else {
                  sendChatReply(`⚠️ @${senderDisplayName || senderUser}, failed to fix feed: ${fixRes.error || 'Check OBS WebSocket'}`);
                }
              })();
              return;
            }

            // Command: !refresh / !ref / !fixaudio / !restartfeed / !resetsrt (Scene Cycle)
            if (lowerText === '!refresh' || lowerText.startsWith('!refresh ') || lowerText === '!ref' || lowerText === '!fixaudio' || lowerText === '!restartfeed' || lowerText === '!resetsrt') {
              const cmdCfg = getCommandConfig('refresh', 'Moderators');
              if (seSettingsRef.current?.obsStreamCommandsEnabled === false || !cmdCfg.enabled) {
                OverlayLogger.overlay(`Twitch IRC !refresh command ignored (disabled in settings)`);
                sendDisabledNotice('refresh');
                return;
              }
              if (!cmdCfg.allowed) {
                OverlayLogger.overlay(`Twitch IRC !refresh command ignored (user lacks ${cmdCfg.role} permission)`);
                sendPermError('refresh', cmdCfg.role);
                return;
              }
              if (isCommandRateLimited('refresh', 6000)) {
                OverlayLogger.overlay('Twitch IRC !refresh ignored due to cooldown');
                return;
              }
              
              const refreshScene = seSettingsRef.current.obsRefreshSceneName || 'refresh';
              const liveScene = seSettingsRef.current.obsLiveSceneName || 'live';
              OverlayLogger.overlay(`Twitch IRC executing !refresh command (switching to "${refreshScene}" -> "${liveScene}")`);

              // Execute scene cycle with strict validation
              (async () => {
                let cycleRes: { success: boolean; error?: string } = { success: false };
                const isLiveBitrate = currentBitrateRef.current !== null && currentBitrateRef.current > 0;

                if (localObsRef.current) {
                  try {
                    cycleRes = await safeObsRefreshCycle(localObsRef.current, refreshScene, liveScene, 6000, {
                      isLiveBitrate,
                      currentBitrate: currentBitrateRef.current ?? undefined
                    });
                  } catch (err: any) {
                    cycleRes = { success: false, error: err?.message || String(err) };
                  }
                }

                if (!cycleRes.success) {
                  try {
                    cycleRes = await withTempObsConnection(
                      OBSWebSocket,
                      {
                        url: seSettingsRef.current.obsWebsocketUrl,
                        port: seSettingsRef.current.obsWebsocketPort || 4455,
                        password: seSettingsRef.current.obsWebsocketPassword || '',
                        timeoutMs: 2500
                      },
                      (tempObs) =>
                        safeObsRefreshCycle(tempObs, refreshScene, liveScene, 6000, {
                          isLiveBitrate,
                          currentBitrate: currentBitrateRef.current ?? undefined
                        })
                    );
                  } catch (err: any) {
                    OverlayLogger.warn(`Local refresh failed: ${formatObsError(err)}`);
                  }
                }

                if (!cycleRes.success) {
                  try {
                    const res = await fetch('/api/obs-stream-control', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        action: 'refresh',
                        obsUrl: seSettingsRef.current.obsWebsocketUrl,
                        obsPassword: seSettingsRef.current.obsWebsocketPassword
                      })
                    });
                    const data = await res.json();
                    if (data.success) {
                      cycleRes = { success: true };
                    } else {
                      cycleRes = { success: false, error: data.error };
                    }
                  } catch (apiErr: any) {
                    cycleRes = { success: false, error: apiErr?.message };
                  }
                }

                if (cycleRes.success) {
                  sendChatReply(`✅ Stream feed refreshed & back Live! 🚀`, { color: 'green' });
                } else {
                  sendChatReply(cycleRes.error || '❌ Failed to refresh feed: Could not switch scenes in OBS.', { color: 'orange' });
                }
              })();

              return;
            }

            // Stream & Scene Commands (!bitrate, !b, !rist, !status, !switch, !ss, !live, !low, !offline, !brb, !starting, !ending, !privacy, !pause, !fix, !f, !trigger, !otrigger, !rtrigger, !autoswitch, etc.)
            const noalbsCmds = ['!bitrate', '!b', '!rist', '!status', '!switch', '!ss', '!live', '!low', '!offline', '!brb', '!starting', '!ending', '!privacy', '!pause', '!trigger', '!otrigger', '!rtrigger', '!autoswitch', '!rec', '!bbb', '!bbs', '!bbm', '!bbsensor', '!bbstart', '!bbstop', '!autostop', '!alias', '!help', '!noalbs', '!source', '!server', '!map', '!weather', '!time', '!distance', '!calories', '!dono'];
            const firstCmdWord = lowerText.split(/\s+/)[0];

            // Commands with specialized dedicated handlers in overlay/page.tsx (do NOT proxy to switcher API)
            const isSpecialOverlayCmd = (
              firstCmdWord === '!clip' ||
              /^!clip\d+$/.test(firstCmdWord) ||
              firstCmdWord === '!cliptheclip' ||
              firstCmdWord === '!replay' ||
              firstCmdWord === '!highlight' ||
              firstCmdWord === '!pic' ||
              firstCmdWord === '!picture' ||
              firstCmdWord === '!screenshot' ||
              firstCmdWord === '!snap' ||
              firstCmdWord === '!so' ||
              firstCmdWord === '!shoutout'
            );

            const isKnownNoalbsCmd = !isSpecialOverlayCmd && (noalbsCmds.includes(firstCmdWord) || (seSettingsRef.current?.noalbsCommandsList || []).some((c: any) => {
              if (c.name?.toLowerCase() === firstCmdWord) return true;
              if (Array.isArray(c.aliases) && c.aliases.some((a: string) => a.toLowerCase() === firstCmdWord)) return true;
              return false;
            }));
            if (isKnownNoalbsCmd) {
              if (seSettingsRef.current?.obsStreamCommandsEnabled !== false) {
                const cmdCfg = getCommandConfig(firstCmdWord, 'Everyone');
                if (!cmdCfg.enabled) {
                  OverlayLogger.overlay(`Twitch IRC ${firstCmdWord} command ignored (disabled in settings)`);
                  sendDisabledNotice(firstCmdWord);
                  return;
                }
                if (!cmdCfg.allowed) {
                  OverlayLogger.overlay(`Twitch IRC ${firstCmdWord} command ignored (user lacks ${cmdCfg.role} permission)`);
                  sendPermError(firstCmdWord, cmdCfg.role);
                  return;
                }
                if (firstCmdWord === '!bitrate' || firstCmdWord === '!b' || firstCmdWord === '!rist' || firstCmdWord === '!status' || firstCmdWord === '!time' || firstCmdWord === '!weather') {
                  if (isCommandRateLimited(firstCmdWord, 4000)) return;
                }
                const formattedLocation = locationDisplayRef.current
                  ? [locationDisplayRef.current.primary, locationDisplayRef.current.secondary].filter(Boolean).join(', ')
                  : (locationRef.current?.primary || seSettingsRef.current?.customLocation);

                fetch('/api/noalbs/command', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    command: chatText,
                    user: senderUser,
                    isMod,
                    isBroadcaster,
                    liveIngest: activeIngestRef.current.bitrateKbps !== null ? {
                      bitrateKbps: activeIngestRef.current.bitrateKbps,
                      rttMs: activeIngestRef.current.rttMs ?? undefined,
                      protocol: activeIngestRef.current.protocol ?? undefined,
                      quality: activeIngestRef.current.quality,
                      activeLinks: activeIngestRef.current.activeLinks,
                    } : undefined,
                    timeDisplay: timeDisplayRef.current?.time,
                    timeDate: timeDisplayRef.current?.date,
                    timezone: timezoneRef.current || (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined),
                    weather: weatherRef.current ? {
                      temp: weatherRef.current.temp,
                      desc: weatherRef.current.desc,
                      id: weatherRef.current.id,
                      feelsLike: weatherRef.current.feelsLike,
                      formatted: weatherDisplayRef.current?.temperature
                    } : undefined,
                    location: formattedLocation,
                    distanceProgress: distanceProgressRef.current
                  })
                })
                .then(res => res.json())
                .then(data => {
                  if (data.success && data.message) {
                    sendChatReply(data.message, { color: 'green' });
                  } else if (!data.success && data.error) {
                    sendChatReply(`⚠️ ${data.error}`, { color: 'orange' });
                  }
                })
                .catch(err => {
                  OverlayLogger.warn(`Switcher command fetch error: ${err.message}`);
                });
                return;
              }
            }

            if (chatText.toLowerCase().startsWith('!so ') || chatText.toLowerCase().startsWith('!shoutout ')) {
              const cmdCfg = getCommandConfig('so', 'Moderators');
              if (!cmdCfg.enabled) {
                OverlayLogger.overlay(`Twitch IRC !so command ignored (disabled in settings)`);
                return;
              }
              if (!cmdCfg.allowed || !isAllowed) {
                OverlayLogger.overlay(`Twitch IRC !so command ignored (user lacks required role permission)`);
                return;
              }

              const parts = chatText.split(/\s+/);
              const target = parts[1] ? parts[1].replace(/^@/, '').trim() : '';
              if (target) {
                OverlayLogger.overlay(`Twitch IRC received !so command for @${target}`);
                const clientId = API_KEYS.TWITCH_CLIENT_ID;
                const freshToken = seSettingsRef.current.twitchToken;

                fetch(`/api/twitch-user?username=${encodeURIComponent(target)}&token=${freshToken || ''}&clientId=${clientId}`)
                  .then(res => res.json())
                  .then(userData => {
                    const displayName = userData.displayName || target;
                    const tpl = seSettingsRef.current.shoutoutAnnouncementTemplate || '📣 Shoutout to @{username} {game}at {url} !';
                    const url = `https://twitch.tv/${target.toLowerCase()}`;
                    const gameStr = userData.gameName ? `playing ${userData.gameName} ` : '';
                    const shoutoutMsg = tpl
                      .replace(/\{username\}/gi, displayName)
                      .replace(/\{name\}/gi, displayName)
                      .replace(/\{game\}/gi, gameStr)
                      .replace(/\{url\}/gi, url);

                    sendChatReply(shoutoutMsg, { color: 'primary' });

                    // Explicitly ensure overlay graphic stays null/hidden for !so chat command
                    setSettings(prev => ({ ...prev, shoutout: null }));
                    fetch('/api/save-settings', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ settings: { shoutout: null } })
                    }).catch(() => {});
                  })
                  .catch(err => OverlayLogger.error('Error fetching user for chat shoutout:', err));
              }
            }

            // Command: !pic / !picture / !screenshot / !snap
            if (
              lowerText === '!pic' ||
              lowerText.startsWith('!pic ') ||
              lowerText === '!picture' ||
              lowerText.startsWith('!picture ') ||
              lowerText === '!screenshot' ||
              lowerText.startsWith('!screenshot ') ||
              lowerText === '!snap' ||
              lowerText.startsWith('!snap ')
            ) {
              const cmdCfg = getCommandConfig('pic', 'Everyone');
              const isEnabled = seSettingsRef.current.picCommandEnabled !== false && cmdCfg.enabled;
              if (!isEnabled) {
                OverlayLogger.overlay('Twitch IRC !pic command ignored (picCommandEnabled is disabled)');
                return;
              }
              if (!cmdCfg.allowed) {
                OverlayLogger.overlay(`Twitch IRC !pic command ignored (user lacks ${cmdCfg.role} permission)`);
                return;
              }

              const cooldownSec = seSettingsRef.current.picCooldownSeconds ?? 15;
              const userPicKey = `pic_cmd_${(senderUser || 'anon').toLowerCase()}`;
              const remainingCooldownMs = getCommandCooldownRemaining(userPicKey, cooldownSec * 1000);
              if (remainingCooldownMs > 0) {
                const formattedTime = formatDurationShort(remainingCooldownMs);
                OverlayLogger.overlay(`Twitch IRC !pic command ignored for @${senderUser} due to per-viewer cooldown (${formattedTime} remaining)`);
                sendChatReply(`⏳ @${senderDisplayName || senderUser}, !pic is on cooldown for you. Please wait ${formattedTime}.`, { color: 'orange' });
                return;
              }
              markCommandExecuted(userPicKey);

              const seToken = seSettingsRef.current.streamElementsToken;
              const webhookUrl = seSettingsRef.current.discordPicWebhookUrl;
              const picPointsEnabled = seSettingsRef.current.picPointsEnabled !== false;
              const picCost = picPointsEnabled ? (seSettingsRef.current.picPointsCost ?? 200) : 0;

              if (!webhookUrl || !webhookUrl.trim()) {
                clearCommandCooldown(userPicKey);
                OverlayLogger.warn('!pic command failed: discordPicWebhookUrl is not configured');
                sendChatReply(`⚠️ @${senderDisplayName || senderUser}, Discord pic channel webhook is not configured in Overlay Settings.`, { color: 'orange' });
                return;
              }

              if (picCost > 0 && (!seToken || !seToken.trim())) {
                clearCommandCooldown(userPicKey);
                OverlayLogger.warn('!pic command failed: streamElementsToken is not configured');
                sendChatReply(`⚠️ @${senderDisplayName || senderUser}, StreamElements is not connected in Overlay Settings to verify points.`, { color: 'orange' });
                return;
              }

              OverlayLogger.overlay(`Twitch IRC !pic command triggered by @${senderDisplayName || senderUser} (Cost: ${picCost} pts)`);

              (async () => {
                // Step 1: Verify & deduct StreamElements points (if points enabled)
                let channelId = seChannelIdRef.current;
                if (picCost > 0) {
                  try {
                    const pointsCheckRes = await fetch('/api/pic-command', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        action: 'check_and_deduct',
                        username: senderUser,
                        pointsCost: picCost,
                        seToken,
                        channelId
                      })
                    });
                    const pointsData = await pointsCheckRes.json();

                    if (!pointsData.success) {
                      clearCommandCooldown(userPicKey);
                      if (pointsData.insufficient) {
                        sendChatReply(`⚠️ @${senderDisplayName || senderUser}, you need at least ${picCost} points to take a stream pic! (You have: ${pointsData.currentPoints ?? 0} pts)`, { color: 'orange' });
                      } else {
                        sendChatReply(`⚠️ @${senderDisplayName || senderUser}, couldn't verify StreamElements points: ${pointsData.error || 'Point check failed'}`, { color: 'orange' });
                      }
                      return;
                    }

                    if (pointsData.channelId) {
                      channelId = pointsData.channelId;
                      seChannelIdRef.current = pointsData.channelId;
                    }
                  } catch (checkErr: any) {
                    clearCommandCooldown(userPicKey);
                    OverlayLogger.error('Failed to contact points API:', checkErr);
                    sendChatReply(`⚠️ @${senderDisplayName || senderUser}, error checking points: ${checkErr?.message || 'Server error'}`, { color: 'orange' });
                    return;
                  }
                }

                // Step 2: Temporarily hide overlay widgets for a clean stream snapshot
                setIsHidingForPic(true);
                await new Promise(r => setTimeout(r, 120)); // Short pause to render clean frame to OBS canvas

                let screenshotRes: { success: boolean; imageData?: string; sceneName?: string; error?: string } = { success: false };

                try {
                  if (localObsRef.current) {
                    screenshotRes = await takeObsScreenshot(localObsRef.current, {
                      imageFormat: 'jpeg',
                      imageQuality: 88
                    });
                  }

                  if (!screenshotRes.success) {
                    try {
                      screenshotRes = await withTempObsConnection(
                        OBSWebSocket,
                        {
                          url: seSettingsRef.current.obsWebsocketUrl,
                          port: seSettingsRef.current.obsWebsocketPort || 4455,
                          password: seSettingsRef.current.obsWebsocketPassword || '',
                          timeoutMs: 3000
                        },
                        (tempObs) =>
                          takeObsScreenshot(tempObs, {
                            imageFormat: 'jpeg',
                            imageQuality: 88
                          })
                      );
                    } catch (connErr: any) {
                      screenshotRes = { success: false, error: formatObsError(connErr) };
                    }
                  }
                } finally {
                  // Restore overlay widgets immediately after snapshot
                  setIsHidingForPic(false);
                }

                // If OBS capture failed, automatically refund points
                if (!screenshotRes.success || !screenshotRes.imageData) {
                  clearCommandCooldown(userPicKey);
                  OverlayLogger.warn(`OBS screenshot failed (${screenshotRes.error}), refunding ${picCost} points to @${senderUser}`);
                  fetch('/api/pic-command', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      action: 'refund_points',
                      username: senderUser,
                      amount: picCost,
                      seToken,
                      channelId
                    })
                  }).catch(() => {});

                  sendChatReply(`❌ Failed to capture stream picture from OBS (${screenshotRes.error || 'OBS WebSocket disconnected'}). Refunded ${picCost} points to @${senderDisplayName || senderUser}.`, { color: 'orange' });
                  return;
                }

                // Step 3: Post snapshot to Discord Pic Webhook
                try {
                  const postRes = await fetch('/api/pic-command', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      action: 'post_to_discord',
                      imageData: screenshotRes.imageData,
                      username: senderUser,
                      displayName: senderDisplayName || senderUser,
                      pointsCost: picCost,
                      sceneName: screenshotRes.sceneName,
                      webhookUrl
                    })
                  });
                  const postData = await postRes.json();

                  if (postData.success) {
                    const customMsg = seSettingsRef.current.picCustomMessage;
                    const successMsg = customMsg
                      ? customMsg
                          .replace(/\{user\}/gi, senderDisplayName || senderUser)
                          .replace(/\{username\}/gi, senderDisplayName || senderUser)
                          .replace(/\{points\}/gi, String(picCost))
                      : `📸 @${senderDisplayName || senderUser} snapped a stream picture! Check it out in the Discord pic channel! 🖼️`;

                    if (seSettingsRef.current.picChatAlertEnabled !== false) {
                      sendChatReply(successMsg, { color: 'green' });
                    }

                    // Show on-screen notification toast if enabled
                    if (seSettingsRef.current.picShowOnOverlay !== false) {
                      showPicToast(senderDisplayName || senderUser, picCost);
                    }
                  } else {
                    // Discord post failed: refund points!
                    clearCommandCooldown(userPicKey);
                    OverlayLogger.error('Discord post failed, refunding points:', postData.error);
                    fetch('/api/pic-command', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        action: 'refund_points',
                        username: senderUser,
                        amount: picCost,
                        seToken,
                        channelId
                      })
                    }).catch(() => {});

                    sendChatReply(`❌ Failed to send picture to Discord (${postData.error || 'Webhook upload error'}). Refunded ${picCost} points to @${senderDisplayName || senderUser}.`, { color: 'orange' });
                  }
                } catch (postErr: any) {
                  clearCommandCooldown(userPicKey);
                  OverlayLogger.error('Error in post_to_discord fetch:', postErr);
                  fetch('/api/pic-command', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      action: 'refund_points',
                      username: senderUser,
                      amount: picCost,
                      seToken,
                      channelId
                    })
                  }).catch(() => {});

                  sendChatReply(`❌ Failed to send picture to Discord (${postErr?.message || 'Network error'}). Refunded ${picCost} points to @${senderDisplayName || senderUser}.`, { color: 'orange' });
                }
              })();

              return;
            }

            // Command: !clip / !clip <title> / clip <title> / !clip <seconds> <title> / !clip30/45/60 <title> / !cliptheclip / !replay / !highlight
            const clipCmdMatch = chatText.trim().match(/^!?(clip\d*|cliptheclip|replay|highlight)(?:\s+([\s\S]*))?$/i);
            if (clipCmdMatch) {
              const cmdCfg = getCommandConfig('clip', 'Everyone');
              const isEnabled = seSettingsRef.current.clipCommandEnabled !== false && cmdCfg.enabled;
              if (!isEnabled) {
                OverlayLogger.overlay('Twitch IRC !clip command ignored (clip command is disabled)');
                return;
              }
              if (!cmdCfg.allowed) {
                OverlayLogger.overlay(`Twitch IRC !clip command ignored (user lacks ${cmdCfg.role} permission)`);
                return;
              }

              const matchedCmd = clipCmdMatch[1].toLowerCase();
              const rawArgs = clipCmdMatch[2] ? clipCmdMatch[2].trim() : '';
              const { duration: clipDuration, title: clipTitle } = parseClipCommandInput(
                matchedCmd,
                rawArgs,
                seSettingsRef.current
              );

              const cooldownSec = seSettingsRef.current.clipCooldownSeconds ?? 30;
              const userClipKey = `clip_cmd_${(senderUser || 'anon').toLowerCase()}`;
              const remainingCooldownMs = getCommandCooldownRemaining(userClipKey, cooldownSec * 1000);
              if (remainingCooldownMs > 0) {
                const formattedTime = formatDurationShort(remainingCooldownMs);
                OverlayLogger.overlay(`Twitch IRC !clip command ignored for @${senderUser} due to per-viewer cooldown (${formattedTime} remaining)`);
                sendChatReply(`⏳ @${senderDisplayName || senderUser}, !clip is on cooldown for you. Please wait ${formattedTime} before clipping again.`, { color: 'orange' });
                return;
              }
              markCommandExecuted(userClipKey);

              const clipMode = seSettingsRef.current.clipSourceMode || 'twitch';
              const seToken = seSettingsRef.current.streamElementsToken;
              const webhookUrl = seSettingsRef.current.discordClipWebhookUrl || seSettingsRef.current.discordPicWebhookUrl;
              const hasSeToken = Boolean(seToken && seToken.trim());
              const clipPointsEnabled = seSettingsRef.current.clipPointsEnabled !== false && hasSeToken;
              const clipCost = clipPointsEnabled ? (seSettingsRef.current.clipPointsCost ?? 0) : 0;

              // Only require Discord webhook if using local OBS replay buffer mode (since local file has nowhere else to go)
              if (clipMode === 'obs' && (!webhookUrl || !webhookUrl.trim())) {
                clearCommandCooldown(userClipKey);
                OverlayLogger.warn('!clip command failed: discordClipWebhookUrl is not configured');
                sendChatReply(`⚠️ @${senderDisplayName || senderUser}, Discord clip channel webhook is not configured in Overlay Settings.`, { color: 'orange' });
                return;
              }

              OverlayLogger.overlay(`Twitch IRC !clip command triggered by @${senderDisplayName || senderUser} (Duration: ${clipDuration}s, Cost: ${clipCost} pts, Title: "${clipTitle}", Cooldown: ${cooldownSec}s)`);

              (async () => {
                // Step 1: Verify & deduct StreamElements points (if points enabled)
                let channelId = seChannelIdRef.current;
                const refundClipPoints = () => {
                  if (clipCost <= 0) return;
                  fetch('/api/clip-command', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      action: 'refund_points',
                      username: senderUser,
                      amount: clipCost,
                      seToken,
                      channelId
                    })
                  }).catch(() => {});
                };
                if (clipCost > 0) {
                  try {
                    const pointsCheckRes = await fetch('/api/clip-command', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        action: 'check_and_deduct',
                        username: senderUser,
                        pointsCost: clipCost,
                        seToken,
                        channelId
                      })
                    });
                    const pointsData = await pointsCheckRes.json();

                    if (!pointsData.success) {
                      clearCommandCooldown(userClipKey);
                      if (pointsData.insufficient) {
                        sendChatReply(`⚠️ @${senderDisplayName || senderUser}, you need at least ${clipCost} points to create a stream clip! (You have: ${pointsData.currentPoints ?? 0} pts)`, { color: 'orange' });
                      } else {
                        sendChatReply(`⚠️ @${senderDisplayName || senderUser}, couldn't verify StreamElements points: ${pointsData.error || 'Point check failed'}`, { color: 'orange' });
                      }
                      return;
                    }

                    if (pointsData.channelId) {
                      channelId = pointsData.channelId;
                      seChannelIdRef.current = pointsData.channelId;
                    }
                  } catch (checkErr: any) {
                    clearCommandCooldown(userClipKey);
                    OverlayLogger.error('Failed to contact points API for !clip:', checkErr);
                    sendChatReply(`⚠️ @${senderDisplayName || senderUser}, error checking points: ${checkErr?.message || 'Server error'}`, { color: 'orange' });
                    return;
                  }
                }

                const clipMode = seSettingsRef.current.clipSourceMode || 'twitch';

                // ============================================================
                // CLOUD MODE: Twitch Native Clip (0 PC Storage / Direct Cloud)
                // ============================================================
                if (clipMode === 'twitch') {
                  try {
                    const broadcasterId = seSettingsRef.current.twitchBroadcasterId;
                    const token = seSettingsRef.current.twitchToken;
                    const clientId = API_KEYS.TWITCH_CLIENT_ID;

                    const clipRes = await fetch('/api/clip-command', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        action: 'create_twitch_clip',
                        broadcasterId,
                        token,
                        clientId,
                        title: clipTitle,
                        duration: clipDuration,
                        username: senderUser,
                        displayName: senderDisplayName || senderUser,
                        channelName: channelName || seSettingsRef.current?.twitchUsername || 'lazesk',
                        sceneName: lastLoggedStateRef.current.currentScene,
                        pointsCost: clipCost,
                        webhookUrl,
                        discordEnabled: seSettingsRef.current.clipDiscordEnabled ?? true,
                        discordDeliveryMode: seSettingsRef.current.clipDiscordDeliveryMode || 'video_auto'
                      }),
                      signal: AbortSignal.timeout(28000),
                    });

                    const clipData = await clipRes.json();

                    if (clipData.success && clipData.clipUrl) {
                      const customMsg = seSettingsRef.current.clipCustomMessage;
                      const fullClipUrl = clipData.clipUrl;

                      let successMsg = '';
                      if (customMsg && customMsg.trim()) {
                        successMsg = customMsg
                          .replace(/\{user\}/gi, `@${senderDisplayName || senderUser}`)
                          .replace(/\{username\}/gi, `@${senderDisplayName || senderUser}`)
                          .replace(/\{url\}/gi, fullClipUrl)
                          .replace(/\{link\}/gi, fullClipUrl)
                          .replace(/\{title\}/gi, clipTitle || 'Stream Clip')
                          .replace(/\{duration\}/gi, String(clipDuration))
                          .replace(/\{points\}/gi, String(clipCost));

                        // Always ensure the Twitch clip link is included in chat even if omitted from custom message template
                        if (!successMsg.includes(fullClipUrl) && !successMsg.includes(clipData.clipId)) {
                          successMsg = `${successMsg} ${fullClipUrl}`;
                        }
                      } else {
                        successMsg = `🎬 Clip created by @${senderDisplayName || senderUser}! ${fullClipUrl}`;
                      }

                      if (seSettingsRef.current.clipChatAlertEnabled !== false) {
                        sendChatReply(successMsg, { color: 'green' });
                      }

                      if (seSettingsRef.current.clipShowOnOverlay !== false) {
                        showClipToast(senderDisplayName || senderUser, clipCost, clipDuration, clipTitle);
                      }
                    } else {
                      clearCommandCooldown(userClipKey);
                      OverlayLogger.error('Twitch clip creation failed:', clipData.error);
                      refundClipPoints();
                      const refundNotice = clipCost > 0 ? ` Refunded ${clipCost} points to @${senderDisplayName || senderUser}.` : '';
                      sendChatReply(`❌ Failed to create clip: ${clipData.error || 'Make sure stream is live on Twitch'}.${refundNotice}`, { color: 'orange' });
                    }
                  } catch (twitchClipErr: any) {
                    clearCommandCooldown(userClipKey);
                    OverlayLogger.error('Twitch clip exception:', twitchClipErr);
                    refundClipPoints();
                    const refundNotice = clipCost > 0 ? ` Refunded ${clipCost} points to @${senderDisplayName || senderUser}.` : '';
                    sendChatReply(`❌ Error creating Twitch clip: ${twitchClipErr?.message || 'Network error'}.${refundNotice}`, { color: 'orange' });
                  }
                  return;
                }

                // ============================================================
                // LOCAL MODE: OBS Studio Replay Buffer MP4
                // ============================================================
                // Step 3: Trigger OBS Replay Buffer
                let replayRes: { success: boolean; replayPath?: string; sceneName?: string; error?: string } = { success: false };

                try {
                  if (localObsRef.current) {
                    replayRes = await triggerObsReplayBuffer(localObsRef.current, 15000);
                  }

                  if (!replayRes.success) {
                    try {
                      replayRes = await withTempObsConnection(
                        OBSWebSocket,
                        {
                          url: seSettingsRef.current.obsWebsocketUrl,
                          port: seSettingsRef.current.obsWebsocketPort || 4455,
                          password: seSettingsRef.current.obsWebsocketPassword || '',
                          timeoutMs: 3000
                        },
                        (tempObs) => triggerObsReplayBuffer(tempObs, 15000)
                      );
                    } catch (connErr: any) {
                      replayRes = { success: false, error: formatObsError(connErr) };
                    }
                  }
                } catch (obsErr: any) {
                  replayRes = { success: false, error: obsErr?.message || String(obsErr) };
                }

                // If OBS capture failed, automatically refund points
                if (!replayRes.success || !replayRes.replayPath) {
                  clearCommandCooldown(userClipKey);
                  OverlayLogger.warn(`OBS replay buffer save failed (${replayRes.error}), refunding ${clipCost} points to @${senderUser}`);
                  refundClipPoints();

                  sendChatReply(`❌ Failed to save replay from OBS (${replayRes.error || 'Replay buffer not active'}). Refunded ${clipCost} points to @${senderDisplayName || senderUser}.`, { color: 'orange' });
                  return;
                }

                // Step 4: Process with FFmpeg and upload to Discord Webhook
                // Supports Local Clip Bridge (http://127.0.0.1:4848), Local Dev (http://127.0.0.1:3000), or current host
                try {
                  const clipPayload = {
                    action: 'process_and_upload',
                    replayPath: replayRes.replayPath,
                    duration: clipDuration,
                    title: clipTitle,
                    username: senderUser,
                    displayName: senderDisplayName || senderUser,
                    pointsCost: clipCost,
                    sceneName: replayRes.sceneName,
                    webhookUrl
                  };

                  let postData: any = null;
                  let lastErr: string = '';
                  const candidateEndpoints = [
                    'http://127.0.0.1:4848/api/clip-command',
                    'http://127.0.0.1:3000/api/clip-command',
                    '/api/clip-command'
                  ];

                  if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
                    candidateEndpoints.unshift('/api/clip-command');
                  }

                  for (const endpoint of candidateEndpoints) {
                    try {
                      const controller = new AbortController();
                      const timeoutId = setTimeout(() => controller.abort(), 45000);
                      const postRes = await fetch(endpoint, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(clipPayload),
                        signal: controller.signal
                      });
                      clearTimeout(timeoutId);

                      if (postRes.ok) {
                        const data = await postRes.json();
                        if (data && data.success) {
                          postData = data;
                          break;
                        } else if (data && data.error) {
                          lastErr = data.error;
                        }
                      } else {
                        const errJson = await postRes.json().catch(() => null);
                        lastErr = errJson?.error || `HTTP ${postRes.status}`;
                      }
                    } catch (e: any) {
                      lastErr = e?.message || String(e);
                    }
                  }

                  if (postData && postData.success) {
                    const customMsg = seSettingsRef.current.clipCustomMessage;
                    const titleDisplay = clipTitle ? ` "${clipTitle}"` : '';
                    const successMsg = customMsg
                      ? customMsg
                          .replace(/\{user\}/gi, senderDisplayName || senderUser)
                          .replace(/\{username\}/gi, senderDisplayName || senderUser)
                          .replace(/\{title\}/gi, clipTitle || 'Stream Clip')
                          .replace(/\{duration\}/gi, String(clipDuration))
                          .replace(/\{points\}/gi, String(clipCost))
                      : `🎬 @${senderDisplayName || senderUser} clipped the last ${clipDuration}s${titleDisplay}! Check it out in the Discord clips channel! 🎥`;

                    if (seSettingsRef.current.clipChatAlertEnabled !== false) {
                      sendChatReply(successMsg, { color: 'green' });
                    }

                    // Show on-screen notification toast if enabled
                    if (seSettingsRef.current.clipShowOnOverlay !== false) {
                      showClipToast(senderDisplayName || senderUser, clipCost, clipDuration, clipTitle);
                    }
                  } else {
                    // Discord post / FFmpeg failed: refund points and clear cooldown!
                    clearCommandCooldown(userClipKey);
                    const errorMsg = postData?.error || lastErr || 'Processing error';
                    OverlayLogger.error('Discord clip upload failed, refunding points:', errorMsg);
                    refundClipPoints();

                    sendChatReply(`❌ Failed to upload clip to Discord (${errorMsg}). Refunded ${clipCost} points to @${senderDisplayName || senderUser}.`, { color: 'orange' });
                  }
                } catch (postErr: any) {
                  clearCommandCooldown(userClipKey);
                  OverlayLogger.error('Error in clip process_and_upload fetch:', postErr);
                  refundClipPoints();

                  sendChatReply(`❌ Failed to process clip (${postErr?.message || 'Network error'}). Refunded ${clipCost} points to @${senderDisplayName || senderUser}.`, { color: 'orange' });
                }
              })();

              return;
            }
          }
        }
      };

      ws.onerror = (err) => {
        OverlayLogger.warn('Twitch IRC WebSocket error:', err);
      };

      ws.onclose = () => {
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
  }, [settings.twitchUsername]);



  // Load settings and set up real-time updates
  useEffect(() => {
    // Helper function to create a stable hash from settings (sorts keys for consistency)
    const createSettingsHash = (settings: OverlaySettings): string => {
      const sorted = Object.keys(settings).sort().reduce((acc, key) => {
        acc[key] = settings[key as keyof OverlaySettings];
        return acc;
      }, {} as Record<string, unknown>);
      return JSON.stringify(sorted);
    };

    const loadSettings = async () => {
      try {
        // Add cache busting and force fresh data
        const timestamp = Date.now();
        const res = await fetch(`/api/get-settings?_t=${timestamp}`, {
          cache: 'no-store',
          headers: {
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'Pragma': 'no-cache'
          }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const data = await res.json();
        if (data) {
          // Merge with defaults to ensure new fields (altitudeDisplay, speedDisplay, weatherConditionDisplay) are initialized
          const mergedSettings = {
            ...DEFAULT_OVERLAY_SETTINGS,
            ...data,
            weatherConditionDisplay: data.weatherConditionDisplay || DEFAULT_OVERLAY_SETTINGS.weatherConditionDisplay,
            altitudeDisplay: data.altitudeDisplay || DEFAULT_OVERLAY_SETTINGS.altitudeDisplay,
            speedDisplay: data.speedDisplay || DEFAULT_OVERLAY_SETTINGS.speedDisplay,
          };
          setSettings(mergedSettings);
          seSettingsRef.current = mergedSettings;
          // Set initial hash to prevent false positives on first poll
          lastSettingsHash.current = createSettingsHash(mergedSettings);
          settingsLoadedRef.current = true; // Mark settings as loaded
        }
        // If no data but request succeeded, keep existing settings (don't reset to defaults)
      } catch (error) {
        // Failed to load settings - keep existing settings instead of resetting
        // This ensures elements stay visible even when API fails
        OverlayLogger.warn('Settings load failed, keeping existing settings', { error });
        // Don't reset to defaults - keep what we have
      } finally {
        setSettingsLoaded(true);
      }
    };

    const pollSettings = async () => {
      try {
        // Relies on Edge CDN cache (s-maxage=4) + ETag 304 instead of holding SSE streams open
        const res = await fetch('/api/get-settings');
        if (res.ok) {
          const data = await res.json();
          if (data) {
            const mergedData = {
              ...DEFAULT_OVERLAY_SETTINGS,
              ...data,
              weatherConditionDisplay: data.weatherConditionDisplay || DEFAULT_OVERLAY_SETTINGS.weatherConditionDisplay,
              altitudeDisplay: data.altitudeDisplay || DEFAULT_OVERLAY_SETTINGS.altitudeDisplay,
              speedDisplay: data.speedDisplay || DEFAULT_OVERLAY_SETTINGS.speedDisplay,
            } as OverlaySettings;

            // Preserve locally-applied live countdown increments if Edge CDN cache is momentarily behind
            const localCountdownTs = seSettingsRef.current?.countdownStateUpdatedAt || 0;
            if (localCountdownTs > (mergedData.countdownStateUpdatedAt || 0)) {
              mergedData.countdownIsRunning = seSettingsRef.current.countdownIsRunning;
              mergedData.countdownEndTimestamp = seSettingsRef.current.countdownEndTimestamp;
              mergedData.countdownPausedRemainingMs = seSettingsRef.current.countdownPausedRemainingMs;
              mergedData.countdownLastAddEvent = seSettingsRef.current.countdownLastAddEvent;
              mergedData.countdownStateUpdatedAt = localCountdownTs;
            }

            const newHash = createSettingsHash(mergedData);
            if (newHash !== lastSettingsHash.current) {
              lastSettingsHash.current = newHash;
              OverlayLogger.settings('Settings & signals updated', {
                locationDisplay: mergedData.locationDisplay,
                showWeather: mergedData.showWeather,
                showMinimap: mergedData.showMinimap,
                obsStreamCommandsEnabled: mergedData.obsStreamCommandsEnabled
              });
              setSettings(mergedData);
              seSettingsRef.current = mergedData;
            }
          }
        }
      } catch (error) {
        OverlayLogger.warn('Settings polling failed', { error });
      }
    };

    // Load initial settings
    loadSettings();

    // Instant 0ms sync when admin dashboard is open in the same browser
    let bc: BroadcastChannel | null = null;
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        bc = new BroadcastChannel('overlay_settings_sync');
        bc.onmessage = (ev) => {
          const data = ev?.data;
          if (data && typeof data === 'object') {
            const mergedData = {
              ...DEFAULT_OVERLAY_SETTINGS,
              ...data,
              weatherConditionDisplay: data.weatherConditionDisplay || DEFAULT_OVERLAY_SETTINGS.weatherConditionDisplay,
              altitudeDisplay: data.altitudeDisplay || DEFAULT_OVERLAY_SETTINGS.altitudeDisplay,
              speedDisplay: data.speedDisplay || DEFAULT_OVERLAY_SETTINGS.speedDisplay,
            } as OverlaySettings;
            lastSettingsHash.current = createSettingsHash(mergedData);
            setSettings(mergedData);
            seSettingsRef.current = mergedData;
          }
        };
      } catch {}
    }

    // 3.5s HTTP polling aligned with 4s CDN s-maxage + ETag 304 (same-browser edits use 0ms BroadcastChannel)
    const stopSettingsPolling = createUnthrottledInterval(pollSettings, 3500);

    // Cleanup on unmount
    return () => {
      stopSettingsPolling();
      try { bc?.close(); } catch {}
    };
  }, []); // Empty dependency array - we want this to run once on mount

  // Local OBS WebSocket instance for direct scene switching inside OBS Browser Source
  const localObsRef = useRef<OBSWebSocket | null>(null);
  const telemetryLogsRef = useRef<ObsTelemetryLogEntry[]>([]);
  const cachedObsScenesRef = useRef<string[]>([]);
  const missingSceneCooldownRef = useRef<Map<string, number>>(new Map());
  const lastAutoSwitchActionAtRef = useRef<number>(0);
  const lastAutoSwitchDiagRef = useRef<string>('');
  const obsVersionInfoRef = useRef<{ obsVersion?: string; obsWebSocketVersion?: string; platform?: string; baseRes?: string; outRes?: string; fps?: string }>({});

  const formatObsLogTime = (date: Date = new Date()) => {
    let hours = date.getHours();
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12; // 0 becomes 12 AM
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `[${hours}:${minutes} ${ampm}]`;
  };

  const appendObsLog = useCallback((level: 'info' | 'warn' | 'error' | 'success', message: string) => {
    const timeStr = formatObsLogTime();
    const formattedMessage = `${timeStr} ${message}`;
    const entry: ObsTelemetryLogEntry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      level,
      message: formattedMessage
    };
    telemetryLogsRef.current = [...telemetryLogsRef.current, entry].slice(-100);
  }, []);

  useEffect(() => {
    if (!settingsLoaded) return;

    let isActive = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let autoBackupInitTimer: ReturnType<typeof setTimeout> | null = null;
    let autoBackupDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let autoBackupIntervalTimer: ReturnType<typeof setInterval> | null = null;
    let activeObs: OBSWebSocket | null = null;
    let obsStopTimers: Array<ReturnType<typeof setTimeout>> = [];

    const clearAutoBackupTimers = () => {
      if (autoBackupInitTimer) {
        clearTimeout(autoBackupInitTimer);
        autoBackupInitTimer = null;
      }
      if (autoBackupDebounceTimer) {
        clearTimeout(autoBackupDebounceTimer);
        autoBackupDebounceTimer = null;
      }
      if (autoBackupIntervalTimer) {
        clearInterval(autoBackupIntervalTimer);
        autoBackupIntervalTimer = null;
      }
    };

    const isPreviewFrame =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('preview') === '1';

    const clearObsStopTimers = () => {
      if (obsStopTimers.length > 0) {
        obsStopTimers.forEach((t) => clearTimeout(t));
        obsStopTimers = [];
      }
    };

    const scheduleRetry = () => {
      if (!isActive) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(connectLocalOBS, 5000);
    };

    const connectLocalOBS = async () => {
      if (!isActive) return;
      try {
        if (localObsRef.current) {
          await disconnectObsSafely(localObsRef.current);
          localObsRef.current = null;
        }
        if (activeObs) {
          await disconnectObsSafely(activeObs);
          activeObs = null;
        }

        let obs: OBSWebSocket;
        try {
          const conn = await connectLocalObsWithFallback(OBSWebSocket, {
            url: seSettingsRef.current.obsWebsocketUrl || settings.obsWebsocketUrl,
            port: seSettingsRef.current.obsWebsocketPort || settings.obsWebsocketPort || 4455,
            password: seSettingsRef.current.obsWebsocketPassword || settings.obsWebsocketPassword || '',
            timeoutMs: 3000,
            isCancelled: () => !isActive
          });
          obs = conn.obs;
        } catch (connErr: any) {
          if (!isActive) return;
          setObsConnected(false);
          const errMsg = formatObsError(connErr);
          console.warn('📡 Direct OBS WebSocket connection failed, retrying in 5s...', errMsg);

          fetch('/api/obs-telemetry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              online: false,
              error: `OBS WebSocket unreachable (${errMsg}). Check OBS > Tools > WebSocket Server Settings.`,
              streaming: false,
              recording: false,
              logs: telemetryLogsRef.current.slice(-50),
              updatedAt: Date.now()
            })
          }).catch(() => {});

          scheduleRetry();
          return;
        }

        if (!isActive) {
          await disconnectObsSafely(obs);
          return;
        }

        activeObs = obs;
        localObsRef.current = obs;
        setObsConnected(true);

        obs.on('ConnectionClosed', () => {
          if (!isActive) return;
          clearAutoBackupTimers();
          setObsConnected(false);
          if (localObsRef.current === obs) localObsRef.current = null;
          if (activeObs === obs) activeObs = null;
          appendObsLog('warn', `[obs-websocket] [WebSocketServer::onClose] WebSocket client disconnected`);
          scheduleRetry();
        });
        obs.on('ConnectionError', (err: any) => {
          if (!isActive) return;
          console.warn('OBS ConnectionError:', err);
          setObsConnected(false);
          if (localObsRef.current === obs) localObsRef.current = null;
          appendObsLog('error', `[obs-websocket] [WebSocketServer::onError] ${formatObsError(err)}`);
        });

        obs.on('CurrentProgramSceneChanged' as any, (data: any) => {
          const sceneName = data?.sceneName || data?.currentProgramSceneName;
          if (sceneName && lastLoggedStateRef.current.currentScene !== sceneName) {
            lastLoggedStateRef.current.currentScene = sceneName;
            appendObsLog('info', `[scene-manager] Switched program scene to: '${sceneName}'`);

            const norm = String(sceneName).trim().toLowerCase();
            const starting = (seSettingsRef.current.obsStartingSceneName || 'starting').trim().toLowerCase();
            const ending = (seSettingsRef.current.obsEndingSceneName || 'ending').trim().toLowerCase();
            const privacy = (seSettingsRef.current.obsPrivacySceneName || 'privacy').trim().toLowerCase();
            const refresh = (seSettingsRef.current.obsRefreshSceneName || 'refresh').trim().toLowerCase();
            const isSpecial = norm === starting || norm === ending || norm === privacy || norm === refresh ||
                              norm.includes('starting') || norm.includes('ending') || norm.includes('privacy') || norm.includes('refresh');

            if (isSpecial) {
              manualOverrideUntilRef.current = Date.now() + 86400000;
              lastBitrateStateRef.current = null;
            } else if (norm === (seSettingsRef.current.obsLiveSceneName || 'live').trim().toLowerCase() || norm.includes('live')) {
              manualOverrideUntilRef.current = 0;
              lastBitrateStateRef.current = 'live';
              startingCheckStartRef.current = 0;
            }

            getObsSceneItems(obs, sceneName).then((sources) => {
              fetch('/api/obs-telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  online: true,
                  currentScene: sceneName,
                  currentSceneSources: sources,
                  streaming: Boolean(lastLoggedStateRef.current.isStreaming),
                  recording: Boolean(lastLoggedStateRef.current.isRecording),
                  scenes: cachedObsScenesRef.current.length > 0 ? cachedObsScenesRef.current : undefined
                })
              }).catch(() => {});
            }).catch(() => {
              fetch('/api/obs-telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  online: true,
                  currentScene: sceneName,
                  streaming: Boolean(lastLoggedStateRef.current.isStreaming),
                  recording: Boolean(lastLoggedStateRef.current.isRecording),
                  scenes: cachedObsScenesRef.current.length > 0 ? cachedObsScenesRef.current : undefined
                })
              }).catch(() => {});
            });
          }
        });

        // Fast 0ms source visibility relay from local OBS to cloud telemetry
        obs.on('SceneItemEnableStateChanged' as any, () => {
          const sc = lastLoggedStateRef.current.currentScene;
          if (sc) {
            getObsSceneItems(obs, sc).then((sources) => {
              fetch('/api/obs-telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  online: true,
                  currentScene: sc,
                  currentSceneSources: sources
                })
              }).catch(() => {});
            }).catch(() => {});
          }
        });

        obs.on('SceneItemListChanged' as any, () => {
          const sc = lastLoggedStateRef.current.currentScene;
          if (sc) {
            getObsSceneItems(obs, sc).then((sources) => {
              fetch('/api/obs-telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  online: true,
                  currentScene: sc,
                  currentSceneSources: sources
                })
              }).catch(() => {});
            }).catch(() => {});
          }
        });

        obs.on('StreamStateChanged' as any, (data: any) => {
          const isLive = Boolean(data?.outputActive);
          const outputState = String(data?.outputState || '');
          if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTING' || outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPING') {
            return;
          }

          const wasStreaming = Boolean(lastLoggedStateRef.current.isStreaming);
          if (lastLoggedStateRef.current.isStreaming !== isLive) {
            lastLoggedStateRef.current.isStreaming = isLive;
            if (isLive) {
              clearObsStopTimers();
              appendObsLog('success', `[rtmp stream: 'simple_stream'] Connecting to RTMP destination...`);
              appendObsLog('success', `[rtmp stream: 'simple_stream'] Connection successful`);
              appendObsLog('success', `==== Streaming Start ====`);
              fetch('/api/obs-telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ online: true, streaming: true, currentScene: lastLoggedStateRef.current.currentScene || '' })
              }).catch(() => {});

              if (seSettingsRef.current.obsStartingSceneOnGoLive !== false) {
                const pickedStartScene = seSettingsRef.current.obsStartingSceneName || 'starting';
                appendObsLog('info', `[scene-manager] Stream started, switching to starting scene: '${pickedStartScene}'`);
                safeObsSwitchScene(obs, pickedStartScene);
                startingCheckStartRef.current = Date.now();
                manualOverrideUntilRef.current = 0;
                lastLoggedStateRef.current.currentScene = pickedStartScene;
                lastBitrateStateRef.current = null;
              }

              // Sync current Twitch title onto YouTube live broadcast once RTMP Auto-Start spins up
              if (seSettingsRef.current.youtubeTitleSyncEnabled && seSettingsRef.current.youtubeConnected) {
                setTimeout(async () => {
                  if (!isActive) return;
                  const first = await triggerYoutubeTitleSyncRef.current('obs_go_live');
                  if (first?.noBroadcast) {
                    setTimeout(() => {
                      if (isActive) {
                        triggerYoutubeTitleSyncRef.current('obs_go_live_retry');
                      }
                    }, 15000);
                  }
                }, 8000);
              }
            } else if (wasStreaming) {
              startingCheckStartRef.current = 0;
              appendObsLog('warn', `[rtmp stream: 'simple_stream'] User stopped the stream`);
              appendObsLog('warn', `==== Streaming Stop ====`);
              fetch('/api/obs-telemetry', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ online: true, streaming: false, currentScene: lastLoggedStateRef.current.currentScene || '' })
              }).catch(() => {});

              // Post Custom End Stream Chat Message
              if (seSettingsRef.current.obsEndingChatMessageEnabled && seSettingsRef.current.obsEndingChatMessage) {
                const endMsg = seSettingsRef.current.obsEndingChatMessage.trim();
                if (endMsg) {
                  fetch('/api/twitch-announcement', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ message: endMsg, dedupKey: 'end_stream_chat' })
                  }).catch(() => {});
                }
              }

              // Immediately end YouTube broadcast (with optional grace delay) when Auto-End on OBS Stop is enabled
              clearObsStopTimers();
              if (seSettingsRef.current.youtubeConnected && seSettingsRef.current.youtubeAutoEndOnObsStop) {
                const graceSec = Math.max(0, Number(seSettingsRef.current.youtubeAutoEndGraceSeconds ?? 15));
                const delayMs = graceSec === 0 ? 3500 : graceSec * 1000;
                obsStopTimers.push(
                  setTimeout(() => {
                    if (!isActive || lastLoggedStateRef.current.isStreaming) return;
                    if (!seSettingsRef.current.youtubeConnected || !seSettingsRef.current.youtubeAutoEndOnObsStop) return;
                    fetch('/api/youtube/auto-schedule-check', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ trigger: 'obs_stream_stop', endActiveIfLive: true }),
                    }).catch(() => {});
                  }, delayMs)
                );
              }

              // Fallback passive checks in case Auto-End is off and user relies on YouTube Auto-Stop
              if (seSettingsRef.current.youtubeConnected && seSettingsRef.current.youtubeAutoScheduleOnEnd) {
                for (const delayMs of [75000, 150000, 240000, 330000]) {
                  obsStopTimers.push(
                    setTimeout(() => {
                      if (!isActive || lastLoggedStateRef.current.isStreaming) return;
                      if (!seSettingsRef.current.youtubeConnected || !seSettingsRef.current.youtubeAutoScheduleOnEnd) return;
                      fetch('/api/youtube/auto-schedule-check', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ trigger: 'obs_stream_stop' }),
                      }).catch(() => {});
                    }, delayMs)
                  );
                }
              }
            }
          }
        });

        obs.on('RecordStateChanged' as any, (data: any) => {
          const isRec = Boolean(data?.outputActive);
          if (lastLoggedStateRef.current.isRecording !== isRec) {
            lastLoggedStateRef.current.isRecording = isRec;
            appendObsLog('info', isRec ? `==== Recording Start ====` : `==== Recording Stop ====`);
          }
        });

        obs.on('ReplayBufferStateChanged' as any, (data: any) => {
          const isBufferActive = Boolean(data?.outputActive);
          appendObsLog('info', isBufferActive ? `[replay-buffer] Replay buffer started` : `[replay-buffer] Replay buffer stopped`);
        });

        obs.on('ReplayBufferSaved' as any, (data: any) => {
          const path = data?.savedReplayPath || 'disk';
          appendObsLog('success', `[replay-buffer] 💾 Replay buffer saved to: ${path}`);
        });

        obs.on('VirtualcamStateChanged' as any, (data: any) => {
          const isCamActive = Boolean(data?.outputActive);
          appendObsLog('info', isCamActive ? `[virtual-cam] Virtual camera started` : `[virtual-cam] Virtual camera stopped`);
        });

        obs.on('InputMuteStateChanged' as any, (data: any) => {
          const inputName = data?.inputName || 'Audio Source';
          const muted = Boolean(data?.inputMuted);
          appendObsLog(muted ? 'warn' : 'success', `[audio-subsystem] '${inputName}' ${muted ? 'MUTED 🔇' : 'UNMUTED 🔊'}`);
        });

        obs.on('StudioModeStateChanged' as any, (data: any) => {
          const studioEnabled = Boolean(data?.studioModeEnabled);
          appendObsLog('info', `[studio-mode] Studio mode ${studioEnabled ? 'enabled' : 'disabled'}`);
        });

        console.log('📡 OBS Browser Source connected directly to local OBS WebSocket!');

        // Automatically ensure Browser Source does not shut down when switching scenes
        ensureOverlayBrowserSourcesPersistent(obs).catch(() => {});

        // Fetch full startup diagnostics to generate authentic OBS log header
        try {
          const [vData, vidData, sceneData, streamData, recordData] = await Promise.allSettled([
            obs.call('GetVersion' as any),
            obs.call('GetVideoSettings' as any),
            obs.call('GetSceneList' as any),
            obs.call('GetStreamStatus' as any),
            obs.call('GetRecordStatus' as any)
          ]);

          const version = vData.status === 'fulfilled' ? (vData.value as any) : null;
          const video = vidData.status === 'fulfilled' ? (vidData.value as any) : null;
          const scenes = sceneData.status === 'fulfilled' ? (sceneData.value as any) : null;
          const stream = streamData.status === 'fulfilled' ? (streamData.value as any) : null;
          const record = recordData.status === 'fulfilled' ? (recordData.value as any) : null;

          lastLoggedStateRef.current.isStreaming = Boolean(stream?.outputActive);
          lastLoggedStateRef.current.isRecording = Boolean(record?.outputActive);

          if (version) {
            obsVersionInfoRef.current.obsVersion = version.obsVersion;
            obsVersionInfoRef.current.obsWebSocketVersion = version.obsWebSocketVersion;
            obsVersionInfoRef.current.platform = version.platformDescription || version.platform;
            appendObsLog('success', `[obs-startup] OBS Studio v${version.obsVersion || '32+'} (${version.platformDescription || 'Windows'})`);
            appendObsLog('info', `[obs-websocket] [WebSocketServer::onOpen] Client connected (Overlay Browser Source)`);
          }

          if (video) {
            const fpsVal = video.fpsNumerator && video.fpsDenominator ? (video.fpsNumerator / video.fpsDenominator).toFixed(2) : '60.00';
            obsVersionInfoRef.current.baseRes = `${video.baseWidth}x${video.baseHeight}`;
            obsVersionInfoRef.current.outRes = `${video.outputWidth}x${video.outputHeight}`;
            obsVersionInfoRef.current.fps = fpsVal;
            appendObsLog('info', `[video-pipeline] Video output: ${video.outputWidth}x${video.outputHeight} @ ${fpsVal} FPS (Canvas: ${video.baseWidth}x${video.baseHeight})`);
          }

          if (scenes) {
            const curScene = scenes.currentProgramSceneName || '';
            lastLoggedStateRef.current.currentScene = curScene;
            appendObsLog('info', `[scene-manager] Current scene: '${curScene}' (${scenes.scenes?.length || 0} scenes available)`);
            const sceneNames = scenes?.scenes ? (scenes.scenes as any[]).map(s => String(s.sceneName || s.name || '')).filter(Boolean) : [];
            cachedObsScenesRef.current = sceneNames;
            const currentSceneSources = curScene ? await getObsSceneItems(obs, curScene).catch(() => undefined) : undefined;
            fetch('/api/obs-telemetry', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                online: true,
                streaming: Boolean(stream?.outputActive),
                recording: Boolean(record?.outputActive),
                currentScene: curScene,
                ...(currentSceneSources && currentSceneSources.length > 0 ? { currentSceneSources } : {}),
                scenes: sceneNames,
                obsVersion: version?.obsVersion,
                obsWebSocketVersion: version?.obsWebSocketVersion,
                platform: version?.platformDescription || version?.platform
              })
            }).catch(() => {});
          }

          if (stream?.outputActive) {
            appendObsLog('success', `[rtmp stream: 'simple_stream'] Stream is active (Uptime: ${stream.outputTimecode || 'LIVE'})`);
          }
        } catch {
          appendObsLog('success', `[obs-websocket] [WebSocketServer::onOpen] Client connected`);
        }

        // Schedule automatic OBS WebSocket configuration backups (zero KV writes when unchanged)
        if (!isPreviewFrame) {
          clearAutoBackupTimers();
          const triggerAutoBackup = (isChangeEvent: boolean) => {
            if (!isActive || localObsRef.current !== obs) return;
            runAutoObsBackupIfNeeded(obs, seSettingsRef.current, { isChangeEvent })
              .then((res) => {
                if (res.uploaded) {
                  appendObsLog('info', `[obs-backup] Auto-backed up OBS scenes & settings to cloud`);
                }
              })
              .catch(() => {});
          };

          const scheduleChangeBackup = () => {
            if (!isActive || localObsRef.current !== obs) return;
            if (autoBackupDebounceTimer) clearTimeout(autoBackupDebounceTimer);
            autoBackupDebounceTimer = setTimeout(() => triggerAutoBackup(true), 120_000);
          };

          autoBackupInitTimer = setTimeout(() => triggerAutoBackup(false), 12_000);
          autoBackupIntervalTimer = setInterval(() => triggerAutoBackup(false), 30 * 60 * 1000);

          for (const evt of [
            'SceneListChanged',
            'SceneItemListChanged',
            'InputCreated',
            'InputRemoved',
            'InputNameChanged',
            'CurrentSceneCollectionChanged',
            'CurrentProfileChanged',
          ]) {
            obs.on(evt as any, scheduleChangeBackup);
          }
        }
      } catch (err: any) {
        if (isActive) {
          setObsConnected(false);
          scheduleRetry();
        }
      }
    };

    connectLocalOBS();

    return () => {
      isActive = false;
      clearObsStopTimers();
      clearAutoBackupTimers();
      if (retryTimer) clearTimeout(retryTimer);
      if (activeObs) {
        disconnectObsSafely(activeObs);
        activeObs = null;
      }
      if (localObsRef.current) {
        disconnectObsSafely(localObsRef.current);
        localObsRef.current = null;
      }
    };
  }, [settingsLoaded, settings.obsAutoSwitchSceneToggle, settings.obsWebsocketPort, settings.obsWebsocketUrl, settings.obsWebsocketPassword, appendObsLog]);

  // Cloud Scene Switch Signal Listener (triggers immediate local scene switch from cloud dashboard or chat commands)
  const lastProcessedSceneSignalRef = useRef<number>(0);
  const manualOverrideUntilRef = useRef<number>(0);

  const processSceneSignal = useCallback((signal: { sceneName: string; timestamp: number }) => {
    if (!signal || !signal.timestamp || !signal.sceneName) return;
    if (signal.timestamp <= lastProcessedSceneSignalRef.current) return;
    lastProcessedSceneSignalRef.current = signal.timestamp;

    console.log(`🎬 [OBS Overlay] Received cloud scene switch signal for: "${signal.sceneName}"`);

    const targetNorm = (signal.sceneName || '').trim().toLowerCase();
    const liveScene = (seSettingsRef.current.obsLiveSceneName || 'live').trim().toLowerCase();
    const lowScene = (seSettingsRef.current.obsLowSceneName || 'low').trim().toLowerCase();
    const offlineScene = (seSettingsRef.current.obsOfflineSceneName || 'offline').trim().toLowerCase();
    const startingScene = (seSettingsRef.current.obsStartingSceneName || 'starting').trim().toLowerCase();
    const endingScene = (seSettingsRef.current.obsEndingSceneName || 'ending').trim().toLowerCase();
    const privacyScene = (seSettingsRef.current.obsPrivacySceneName || 'privacy').trim().toLowerCase();
    const refreshScene = (seSettingsRef.current.obsRefreshSceneName || 'refresh').trim().toLowerCase();

    const isSpecial = targetNorm === startingScene || targetNorm === endingScene || targetNorm === privacyScene || targetNorm === refreshScene ||
                      targetNorm.includes('starting') || targetNorm.includes('ending') || targetNorm.includes('privacy') || targetNorm.includes('refresh');
    const isLiveTarget = targetNorm === liveScene || targetNorm.includes('live');
    const isLowTarget = targetNorm === lowScene || targetNorm.includes('low');
    const isOfflineTarget = targetNorm === offlineScene || targetNorm.includes('offline') || targetNorm.includes('brb');

    if (isSpecial) {
      manualOverrideUntilRef.current = Date.now() + 86400000;
      lastBitrateStateRef.current = null;
      lastLoggedStateRef.current.currentScene = signal.sceneName;
      appendObsLog('info', `[special-scene] Switched to '${signal.sceneName}'. Auto-switch PAUSED.`);
    } else if (isLiveTarget) {
      manualOverrideUntilRef.current = Date.now() + 20000;
      lastBitrateStateRef.current = 'live';
      lastLoggedStateRef.current.currentScene = signal.sceneName;
      appendObsLog('info', `[manual-override] Switched to LIVE (holding for 20s to let video feed connect)`);
    } else if (isLowTarget) {
      manualOverrideUntilRef.current = Date.now() + 60000;
      lastBitrateStateRef.current = 'low';
      lastLoggedStateRef.current.currentScene = signal.sceneName;
      appendObsLog('info', `[manual-override] Pausing auto-switch for 60s to stay on '${signal.sceneName}'`);
    } else if (isOfflineTarget) {
      manualOverrideUntilRef.current = Date.now() + 60000;
      lastBitrateStateRef.current = 'offline';
      lastLoggedStateRef.current.currentScene = signal.sceneName;
      appendObsLog('info', `[manual-override] Pausing auto-switch for 60s to stay on '${signal.sceneName}'`);
    } else {
      manualOverrideUntilRef.current = Date.now() + 86400000;
      lastBitrateStateRef.current = null;
      lastLoggedStateRef.current.currentScene = signal.sceneName;
      appendObsLog('info', `[custom-scene] Switched to '${signal.sceneName}'. Auto-switch PAUSED.`);
    }

    if (localObsRef.current) {
      safeObsSwitchScene(localObsRef.current, signal.sceneName).then(ok => {
        if (ok) {
          lastLoggedStateRef.current.currentScene = signal.sceneName;
          appendObsLog('success', `[cloud-relay] Switched OBS program scene to '${signal.sceneName}'`);
        }
      });
    }
  }, [appendObsLog]);

  useEffect(() => {
    if (settings.obsSceneSwitchSignal) {
      processSceneSignal(settings.obsSceneSwitchSignal);
    }
  }, [settings.obsSceneSwitchSignal, processSceneSignal]);

  // Note: obsSceneSwitchSignal is delivered cleanly through the unified 10s /api/get-settings sync above,
  // avoiding a separate 1.5s polling loop (~57,600 invocations/day saved).

  // Periodic OBS Telemetry Reporter (relays Dropped Frames, Uptime, CPU %, FPS, and Logs to cloud)
  useEffect(() => {
    if (!obsConnected) return;

    let isActive = true;
    let isReporting = false;
    let isReportingStartedAt = 0;
    let lastOutputBytes = 0;
    let lastBytesTimestamp = 0;
    let lastPostTimestamp = 0;
    let lastReportedState: {
      streaming?: boolean;
      recording?: boolean;
      scene?: string;
      droppedFrames?: number;
      cpuUsage?: number;
    } = {};

    const reportTelemetry = async () => {
      if (!isActive || !localObsRef.current) return;
      if (isReporting) {
        if (Date.now() - isReportingStartedAt > 8000) {
          isReporting = false;
        } else {
          return;
        }
      }
      isReporting = true;
      isReportingStartedAt = Date.now();

      try {
        const timeoutPromise = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('OBS call timeout')), 3500));
        const dataPromise = Promise.allSettled([
          localObsRef.current.call('GetStreamStatus'),
          localObsRef.current.call('GetRecordStatus'),
          localObsRef.current.call('GetStats'),
          localObsRef.current.call('GetCurrentProgramScene')
        ]);
        const [streamStatus, recordStatus, stats, currentSceneData] = await Promise.race([dataPromise, timeoutPromise]);

        const stream = streamStatus.status === 'fulfilled' ? streamStatus.value : null;
        const record = recordStatus.status === 'fulfilled' ? recordStatus.value : null;
        const st = stats.status === 'fulfilled' ? stats.value : null;
        const scene = currentSceneData.status === 'fulfilled' ? currentSceneData.value : null;

        const isStreaming = Boolean(stream?.outputActive);
        const isRecording = Boolean(record?.outputActive);
        lastLoggedStateRef.current.isStreaming = isStreaming;
        lastLoggedStateRef.current.isRecording = isRecording;

        // Compute bitrate in kbps from outputBytes delta
        let outputBitrateKbps = 0;
        const now = Date.now();
        if (isStreaming && typeof stream?.outputBytes === 'number') {
          if (lastOutputBytes > 0 && lastBytesTimestamp > 0 && now > lastBytesTimestamp) {
            const deltaBytes = stream.outputBytes - lastOutputBytes;
            const deltaSeconds = (now - lastBytesTimestamp) / 1000;
            if (deltaSeconds > 0 && deltaBytes >= 0) {
              outputBitrateKbps = Math.round((deltaBytes * 8) / deltaSeconds / 1000);
            }
          }
          lastOutputBytes = stream.outputBytes;
          lastBytesTimestamp = now;
        } else {
          lastOutputBytes = 0;
          lastBytesTimestamp = 0;
        }

        const droppedFrames = stream?.outputSkippedFrames ?? 0;
        const totalFrames = stream?.outputTotalFrames ?? 0;
        const droppedFramesPercent = totalFrames > 0
          ? parseFloat(((droppedFrames / totalFrames) * 100).toFixed(1))
          : 0;

        const cpuUsagePercent = st?.cpuUsage ? parseFloat(st.cpuUsage.toFixed(1)) : 0;
        const fps = st?.activeFps ? parseFloat(st.activeFps.toFixed(2)) : 60;
        const currentScene = scene?.currentProgramSceneName || (scene as any)?.sceneName || '';

        if (currentScene) {
          lastLoggedStateRef.current.currentScene = currentScene;
          const norm = currentScene.trim().toLowerCase();
          const starting = (seSettingsRef.current.obsStartingSceneName || 'starting').trim().toLowerCase();
          const ending = (seSettingsRef.current.obsEndingSceneName || 'ending').trim().toLowerCase();
          const privacy = (seSettingsRef.current.obsPrivacySceneName || 'privacy').trim().toLowerCase();
          const refresh = (seSettingsRef.current.obsRefreshSceneName || 'refresh').trim().toLowerCase();
          const isSpecial = norm === starting || norm === ending || norm === privacy || norm === refresh ||
                            norm === 'starting' || norm === 'ending' || norm === 'privacy' || norm === 'refresh' ||
                            norm.includes('starting') || norm.includes('ending') || norm.includes('priv') || norm.includes('pause') ||
                            (norm.includes('refresh') && !norm.includes('live'));

          if (isSpecial) {
            const isStarting = norm === starting || norm.includes('starting');
            if (!(isStarting && startingCheckStartRef.current > 0)) {
              manualOverrideUntilRef.current = Date.now() + 86400000;
              lastBitrateStateRef.current = null;
            }
          }
        }

        // Rate-limited authentic OBS log reports
        const lastHealthLog = lastLoggedStateRef.current.lastHealthLogTime || 0;
        if (now - lastHealthLog > 60000) {
          lastLoggedStateRef.current.lastHealthLogTime = now;
          if (isStreaming) {
            appendObsLog('info', `[system-health] Uptime: ${stream?.outputTimecode || '00:00:00'} | Bitrate: ${outputBitrateKbps} kbps | Dropped: ${droppedFrames} (${droppedFramesPercent}%) | CPU: ${cpuUsagePercent}% | ${fps} FPS`);
          } else {
            appendObsLog('info', `[system-health] Status: Standby | Scene: '${currentScene}' | CPU: ${cpuUsagePercent}% | RAM: ${st?.memoryUsage ? Math.round(st.memoryUsage) : 0} MB | ${fps} FPS`);
          }
        }

        if (droppedFrames > (lastLoggedStateRef.current.lastDroppedFrames || 0)) {
          const delta = droppedFrames - (lastLoggedStateRef.current.lastDroppedFrames || 0);
          lastLoggedStateRef.current.lastDroppedFrames = droppedFrames;
          appendObsLog('error', `[rtmp stream: 'simple_stream'] ⚠️ Dropped frames: +${delta} dropped (${droppedFrames} total / ${droppedFramesPercent}%) | Bitrate: ${outputBitrateKbps} kbps`);
        }

        // Smart Diffing & User Configured Heartbeat:
        // POST immediately if state changed (scene switch, stream start/stop, dropped frames change),
        // otherwise only send a periodic heartbeat (configured by user, default 45s; TTL on server is 180s).
        const hasCriticalChange =
          lastReportedState.streaming !== isStreaming ||
          lastReportedState.recording !== isRecording ||
          lastReportedState.scene !== currentScene ||
          lastReportedState.droppedFrames !== droppedFrames ||
          Math.abs((lastReportedState.cpuUsage || 0) - cpuUsagePercent) > 15.0;

        const heartbeatInterval = Math.max(30000, (seSettingsRef.current?.obsTelemetryInterval || 45) * 1000);
        // Stretch standby telemetry heartbeats (~150s vs 45s live) to save serverless calls when idle
        const effectiveHeartbeat = isStreaming ? heartbeatInterval : Math.max(150000, heartbeatInterval * 3);
        const shouldPost = lastPostTimestamp === 0 || hasCriticalChange || (now - lastPostTimestamp >= effectiveHeartbeat);

        if (shouldPost) {
          lastPostTimestamp = now;
          lastReportedState = {
            streaming: isStreaming,
            recording: isRecording,
            scene: currentScene,
            droppedFrames,
            cpuUsage: cpuUsagePercent
          };

          let mediaFeedLive: boolean | undefined = undefined;
          let mediaFeedState: string | undefined = undefined;
          let mediaFeedSource: string | undefined = undefined;
          try {
            const feedStatus = await getObsMediaFeedLiveStatus(localObsRef.current, currentScene);
            mediaFeedLive = feedStatus.isLive;
            mediaFeedState = feedStatus.mediaState;
            mediaFeedSource = feedStatus.sourceName;
          } catch {}

          let currentSceneSources: ObsSceneItemInfo[] | undefined = undefined;
          try {
            if (currentScene && localObsRef.current) {
              const items = await getObsSceneItems(localObsRef.current, currentScene);
              if (items && items.length > 0) {
                currentSceneSources = items;
              }
            }
          } catch {}

          const payload = {
            online: true,
            streaming: isStreaming,
            recording: isRecording,
            mediaFeedLive,
            mediaFeedState,
            mediaFeedSource,
            uptimeTimecode: stream?.outputTimecode || (isStreaming ? '00:00:00' : undefined),
            uptimeDurationMs: stream?.outputDuration,
            outputBytes: stream?.outputBytes,
            outputBitrateKbps,
            ingestBitrateKbps: activeIngestRef.current.bitrateKbps ?? undefined,
            ingestRttMs: activeIngestRef.current.rttMs ?? undefined,
            ingestProtocol: activeIngestRef.current.protocol ?? undefined,
            ingestQuality: activeIngestRef.current.quality,
            ingestActiveLinks: activeIngestRef.current.activeLinks,
            droppedFrames,
            totalFrames,
            droppedFramesPercent,
            cpuUsagePercent,
            memoryUsageMb: st?.memoryUsage ? Math.round(st.memoryUsage) : undefined,
            fps,
            renderSkippedFrames: st?.renderSkippedFrames,
            renderTotalFrames: st?.renderTotalFrames,
            currentScene,
            currentSceneSources,
            obsVersion: obsVersionInfoRef.current.obsVersion,
            obsWebSocketVersion: obsVersionInfoRef.current.obsWebSocketVersion,
            platform: obsVersionInfoRef.current.platform,
            scenes: cachedObsScenesRef.current.length > 0 ? cachedObsScenesRef.current : undefined,
            logs: telemetryLogsRef.current.slice(-25),
            weather: weatherRef.current ? {
              temp: weatherRef.current.temp,
              desc: weatherRef.current.desc,
              feelsLike: weatherRef.current.feelsLike,
              id: weatherRef.current.id,
            } : undefined,
            location: locationRef.current ? {
              primary: locationRef.current.primary,
              secondary: locationRef.current.secondary,
            } : undefined,
            timezone: timezoneRef.current || undefined,
          };

          fetch('/api/obs-telemetry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(4000),
          }).catch(() => {});
        }
      } catch {
        // Ignore background telemetry errors
      } finally {
        isReporting = false;
      }
    };

    reportTelemetry();
    const stopTelemetryInterval = createUnthrottledInterval(reportTelemetry, 10000);

    return () => {
      isActive = false;
      stopTelemetryInterval();
    };
  }, [obsConnected, settings.obsTelemetryInterval, appendObsLog]);

  // Listen for Cloud Command Signals (e.g. !start or !end triggered via Vercel or Admin Menu)
  // Initialize with current timestamp so stale persisted signals from previous sessions are NOT executed on boot/reload
  const lastProcessedSignalRef = useRef<number>(Date.now());

  useEffect(() => {
    if (settings.obsStreamCommandsEnabled !== true) return;
    const signal = settings.obsStreamCommandSignal;
    if (!signal || !signal.timestamp || !signal.action) return;
    // Ignore signals that are already processed or older than 45 seconds (accommodates cross-lambda SSE 10s poll + reconnects)
    if (signal.timestamp <= lastProcessedSignalRef.current || (Date.now() - signal.timestamp > 45000)) {
      return;
    }

    lastProcessedSignalRef.current = signal.timestamp;
    OverlayLogger.overlay(`📡 Received cloud stream command signal: ${signal.action}`);

    const obsAction = signal.action;

    const runSignalCommand = async () => {
      const currentCfg = seSettingsRef.current || settings;
      const targetUrl = currentCfg.obsWebsocketUrl || 'ws://127.0.0.1:4455';
      const targetPort = currentCfg.obsWebsocketPort || 4455;
      const targetPass = currentCfg.obsWebsocketPassword || '';
      const refreshScene = currentCfg.obsRefreshSceneName || 'refresh';
      const liveScene = currentCfg.obsLiveSceneName || 'live';
      const isLiveBitrate = currentBitrateRef.current !== null && currentBitrateRef.current > 0;
      const controlOpts = {
        refreshScene,
        liveScene,
        delayMs: 6000,
        isLiveBitrate,
        currentBitrate: currentBitrateRef.current ?? undefined,
        streamSourceName: currentCfg.ristObsSourceName || undefined
      };

      // Direct execution on active local OBS WebSocket
      if (localObsRef.current) {
        try {
          const directRes = await safeObsStreamControlResult(localObsRef.current, obsAction, controlOpts);
          if (directRes.success) return;
          OverlayLogger.warn(`Direct signal ${obsAction} returned error, retrying fresh WS: ${directRes.error || 'unknown'}`);
        } catch (directErr) {
          OverlayLogger.warn(`Direct signal ${obsAction} threw, retrying fresh WS: ${formatObsError(directErr)}`);
        }
      }

      // On-demand connection with full URL fallback + timeout + guaranteed cleanup
      try {
        const res = await withTempObsConnection(
          OBSWebSocket,
          { url: targetUrl, port: targetPort, password: targetPass, timeoutMs: 2500 },
          (tempObs) => safeObsStreamControlResult(tempObs, obsAction, controlOpts)
        );
        if (!res.success) {
          OverlayLogger.error(`Failed to execute stream signal ${obsAction}: ${res.error || 'OBS returned unsuccessful status'}`);
        }
      } catch (err) {
        OverlayLogger.error(`Failed to execute stream signal ${obsAction}: ${formatObsError(err)}`);
      }
    };

    runSignalCommand();
  }, [settings.obsStreamCommandSignal, settings.obsStreamCommandsEnabled]);

  // Listen for Cloud Source Toggle Signals (show / hide source in OBS from dashboard or mobile)
  const lastProcessedSourceSignalRef = useRef<number>(Date.now());
  useEffect(() => {
    const signal = settings.obsSourceToggleSignal;
    if (!signal || !signal.timestamp || !signal.sceneName || signal.sceneItemId === undefined) return;
    if (signal.timestamp <= lastProcessedSourceSignalRef.current || (Date.now() - signal.timestamp > 45000)) {
      return;
    }
    lastProcessedSourceSignalRef.current = signal.timestamp;
    OverlayLogger.overlay(`📡 Received source toggle signal: "${signal.sourceName || signal.sceneItemId}" -> ${signal.enabled ? 'SHOW' : 'HIDE'}`);

    const runSourceToggle = async () => {
      const execToggle = async (obs: OBSWebSocket) => {
        const ok = await toggleObsSceneItem(obs, signal.sceneName, signal.sceneItemId, signal.enabled, signal.sourceName);
        const sources = await getObsSceneItems(obs, signal.sceneName).catch(() => []);
        if (sources.length > 0) {
          fetch('/api/obs-telemetry', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              online: true,
              currentScene: signal.sceneName,
              currentSceneSources: sources
            })
          }).catch(() => {});
        }
        return ok;
      };

      try {
        if (localObsRef.current) {
          const ok = await execToggle(localObsRef.current);
          if (ok) return;
        }
        const currentCfg = seSettingsRef.current || settings;
        await withTempObsConnection(
          OBSWebSocket,
          {
            url: currentCfg.obsWebsocketUrl,
            port: currentCfg.obsWebsocketPort || 4455,
            password: currentCfg.obsWebsocketPassword || '',
            timeoutMs: 2500
          },
          execToggle
        );
      } catch {}
    };

    runSourceToggle();
  }, [settings.obsSourceToggleSignal]);

  // Listen for Cloud Source Remove Signals (delete source from OBS scene from dashboard or mobile)
  const lastProcessedRemoveSignalRef = useRef<number>(Date.now());
  useEffect(() => {
    const signal = settings.obsSourceRemoveSignal;
    if (!signal || !signal.timestamp || !signal.sceneName || signal.sceneItemId === undefined) return;
    if (signal.timestamp <= lastProcessedRemoveSignalRef.current || (Date.now() - signal.timestamp > 45000)) {
      return;
    }
    lastProcessedRemoveSignalRef.current = signal.timestamp;
    OverlayLogger.overlay(`🗑️ Received source remove signal: "${signal.sourceName || signal.sceneItemId}" from "${signal.sceneName}"`);

    const runSourceRemove = async () => {
      const execRemove = async (obs: OBSWebSocket) => {
        const ok = await removeObsSceneItem(obs, signal.sceneName, signal.sceneItemId, signal.sourceName);
        const sources = await getObsSceneItems(obs, signal.sceneName).catch(() => []);
        fetch('/api/obs-telemetry', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            online: true,
            currentScene: signal.sceneName,
            currentSceneSources: sources
          })
        }).catch(() => {});
        return ok;
      };

      try {
        if (localObsRef.current) {
          const ok = await execRemove(localObsRef.current);
          if (ok) return;
        }
        const currentCfg = seSettingsRef.current || settings;
        await withTempObsConnection(
          OBSWebSocket,
          {
            url: currentCfg.obsWebsocketUrl,
            port: currentCfg.obsWebsocketPort || 4455,
            password: currentCfg.obsWebsocketPassword || '',
            timeoutMs: 2500
          },
          execRemove
        );
      } catch {}
    };

    runSourceRemove();
  }, [settings.obsSourceRemoveSignal]);


  // Reset scene state tracking when toggle is disabled so it evaluates immediately when re-enabled
  useEffect(() => {
    if (!settings.obsAutoSwitchSceneToggle) {
      lastBitrateStateRef.current = null;
      consecutiveOfflineChecksRef.current = 0;
      consecutiveLowChecksRef.current = 0;
      consecutiveLiveChecksRef.current = 0;
    }
  }, [settings.obsAutoSwitchSceneToggle]);

  useEffect(() => {
    const staleThresholdMs = settings.obsAutoSwitchSceneToggle ? 20000 : 30000;
    const isStale = bitrateUpdateTimestamp > 0 && (Date.now() - bitrateUpdateTimestamp) > staleThresholdMs;
    const offlineThreshold = settings.obsOfflineBitrateThreshold ?? 400;
    const lowThreshold = settings.obsLowBitrateThreshold ?? 1100;
    const rttLowThreshold = Math.max(MIN_RTT_THRESHOLD_MS, settings.obsRttThreshold ?? 2500);
    const rttBrbThreshold = Math.max(MIN_RTT_THRESHOLD_MS, settings.obsRttOfflineThreshold ?? 3500);

    const lowTriggerEnabled = settings.obsLowBitrateTriggerEnabled !== false;
    const offTriggerEnabled = settings.obsOfflineBitrateTriggerEnabled !== false;
    const rttTriggerEnabled = settings.rttTriggerEnabled !== false;
    const rttLowTriggerEnabled = settings.obsRttLowTriggerEnabled !== false;
    const rttBrbTriggerEnabled = settings.obsRttOfflineTriggerEnabled !== false;

    const currentSceneNorm = (lastLoggedStateRef.current.currentScene || '').trim().toLowerCase();
    const lowNormForEval = (settings.obsLowSceneName || 'low').trim().toLowerCase();
    const offlineNormForEval = (settings.obsOfflineSceneName || 'offline').trim().toLowerCase();
    const isCurrentlyDegraded =
      lastBitrateStateRef.current === 'low' ||
      lastBitrateStateRef.current === 'offline' ||
      currentSceneNorm === lowNormForEval ||
      currentSceneNorm.includes('low') ||
      currentSceneNorm === offlineNormForEval ||
      (currentSceneNorm.includes('offline') && !currentSceneNorm.includes('vertical')) ||
      currentSceneNorm.includes('brb');

    const { isOffline, isLow, isLive } = evaluateStreamHealth({
      bitrate: currentBitrate,
      rtt: currentRtt,
      isStale,
      isCurrentlyDegraded,
      lowBitrateEnabled: lowTriggerEnabled,
      lowBitrateThreshold: lowThreshold,
      offlineBitrateEnabled: offTriggerEnabled,
      offlineBitrateThreshold: offlineThreshold,
      rttEnabled: rttTriggerEnabled,
      rttLowEnabled: rttLowTriggerEnabled,
      rttLowThreshold,
      rttOfflineEnabled: rttBrbTriggerEnabled,
      rttOfflineThreshold: rttBrbThreshold,
    });
    const hasFetchedStats = bitrateUpdateTimestamp > 0;

    // Track consecutive checks to prevent switching on momentary network hiccups
    const requiredChecks = Math.max(3, settings.obsChecksBeforeSwitching ?? 3);
    if (isOffline) {
      consecutiveLowChecksRef.current = 0;
      consecutiveLiveChecksRef.current = 0;
      consecutiveOfflineChecksRef.current += 1;
    } else if (isLow) {
      consecutiveOfflineChecksRef.current = 0;
      consecutiveLiveChecksRef.current = 0;
      consecutiveLowChecksRef.current += 1;
    } else if (isLive) {
      consecutiveOfflineChecksRef.current = 0;
      consecutiveLowChecksRef.current = 0;
      consecutiveLiveChecksRef.current += 1;
    }

    // DIAGNOSTIC LOG (only print to OBS console when state changes to avoid 2.5s log spam)
    const logMsg = `obsConn=${obsConnected} bitrate=${currentBitrate} rtt=${currentRtt} offline=${isOffline} (${consecutiveOfflineChecksRef.current}/${requiredChecks}) low=${isLow} live=${isLive} lastState=${lastBitrateStateRef.current}`;
    if (lastAutoSwitchDiagRef.current !== logMsg) {
      lastAutoSwitchDiagRef.current = logMsg;
      console.log('[AUTO-SWITCH] State check:', logMsg);
      setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ${logMsg}`);
    }

    if (!obsConnected || !hasFetchedStats) {
      return;
    }

    const activeScene = (lastLoggedStateRef.current.currentScene || '').trim().toLowerCase();
    if (!activeScene) {
      // Do not auto-switch if current scene is not yet confirmed
      return;
    }

    // Switch scene via direct local WebSocket first, then fallback to on-demand WS / API
    const switchSceneViaApi = async (sceneName: string): Promise<boolean> => {
      const sceneKey = sceneName.trim().toLowerCase();
      const cooledUntil = missingSceneCooldownRef.current.get(sceneKey) || 0;
      if (Date.now() < cooledUntil) {
        return false;
      }

      if (cachedObsScenesRef.current.length > 0 && !findMatchingObsScene(cachedObsScenesRef.current, sceneName)) {
        missingSceneCooldownRef.current.set(sceneKey, Date.now() + 60000);
        setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ⚠️ Scene "${sceneName}" not found in OBS (skipping retries for 60s)`);
        console.warn(`⚠️ [AUTO-SWITCH] Scene "${sceneName}" not in OBS scenes [${cachedObsScenesRef.current.join(', ')}] — skipping retries for 60s.`);
        return false;
      }

      setLastSwitchLog(`[${new Date().toLocaleTimeString()}] 🔄 Switching scene to: ${sceneName}`);

      // 1. Try existing active local WebSocket connection (Fastest & 100% reliable inside OBS)
      if (localObsRef.current) {
        const switched = await safeObsSwitchScene(localObsRef.current, sceneName);
        if (switched) {
          setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ✅ Switched via Local WebSocket: ${sceneName}`);
          return true;
        }
        // Verify if OBS is actually connected and the scene simply doesn't exist (avoids temp WS & Vercel API spam)
        try {
          const listRes: any = await localObsRef.current.call('GetSceneList');
          const scenes = listRes?.scenes ? listRes.scenes.map((s: any) => String(s.sceneName || s.name || '')).filter(Boolean) : [];
          if (scenes.length > 0) {
            cachedObsScenesRef.current = scenes;
            if (!findMatchingObsScene(scenes, sceneName)) {
              missingSceneCooldownRef.current.set(sceneKey, Date.now() + 60000);
              setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ⚠️ Scene "${sceneName}" not found in OBS (skipping retries for 60s)`);
              return false;
            }
          }
        } catch {}
      }

      // 2. Try isolated on-demand WebSocket connection (guaranteed cleanup, never leaks sockets)
      const currentCfg = seSettingsRef.current || settings;
      try {
        const switchedOnDemand = await withTempObsConnection(
          OBSWebSocket,
          {
            url: currentCfg.obsWebsocketUrl,
            port: currentCfg.obsWebsocketPort || 4455,
            password: currentCfg.obsWebsocketPassword || '',
            timeoutMs: 2500
          },
          async (tempObs) => {
            const ok = await safeObsSwitchScene(tempObs, sceneName);
            if (!ok) {
              const listRes: any = await tempObs.call('GetSceneList').catch(() => null);
              const scenes = listRes?.scenes ? listRes.scenes.map((s: any) => String(s.sceneName || s.name || '')).filter(Boolean) : [];
              if (scenes.length > 0) {
                cachedObsScenesRef.current = scenes;
                if (!findMatchingObsScene(scenes, sceneName)) {
                  missingSceneCooldownRef.current.set(sceneKey, Date.now() + 60000);
                }
              }
            }
            return ok;
          }
        );
        if (switchedOnDemand) {
          setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ✅ Switched via Local WebSocket: ${sceneName}`);
          return true;
        }
        if ((missingSceneCooldownRef.current.get(sceneKey) || 0) > Date.now()) {
          setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ⚠️ Scene "${sceneName}" not found in OBS (skipping retries for 60s)`);
          return false;
        }
      } catch (connErr) {
        console.warn('On-demand OBS scene switch failed:', formatObsError(connErr));
      }

      // 3. Fallback to API route if direct WS fails
      try {
        console.log(`📡 Calling /api/obs-switch-scene for: ${sceneName}`);
        const res = await fetch('/api/obs-switch-scene', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sceneName,
            obsUrl: settings.obsWebsocketUrl,
            obsPassword: settings.obsWebsocketPassword
          })
        });
        const data = await res.json();
        if (data.success) {
          setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ✅ Switched to: ${sceneName}`);
          console.log(`📡 Scene switched to: ${sceneName}`);
          return true;
        } else {
          setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ❌ Failed: ${data.error}`);
          console.warn(`📡 Scene switch failed: ${data.error}`);
          return false;
        }
      } catch (err) {
        setLastSwitchLog(`[${new Date().toLocaleTimeString()}] ❌ API Error: ${String(err)}`);
        console.warn(`📡 Scene switch API error:`, err);
        return false;
      }
    };

    // 1. Ingest Go-Live Check on Stream Start (Belabox SRT or RIST — always evaluated when starting check is active)
    if (startingCheckStartRef.current > 0) {
      manualOverrideUntilRef.current = 0; // Clear any manual override during starting check
      const ingestName = formatIngestLabel(activeIngestRef.current.protocol);
      const liveScene = (settings.obsLiveSceneName || 'live').trim().toLowerCase();
      // If OBS is already on the live scene, the transition already occurred!
      if (activeScene && (activeScene === liveScene || (activeScene.includes('live') && !activeScene.includes('vertical')))) {
        startingCheckStartRef.current = 0;
        lastBitrateStateRef.current = 'live';
        return;
      }

      const checkWindowSec = Math.max(60, settings.obsStartingSceneCheckSeconds ?? 60);
      const checkDurationMs = checkWindowSec * 1000;
      const elapsedMs = Math.max(0, Date.now() - startingCheckStartRef.current);

      if (elapsedMs >= checkDurationMs) {
        startingCheckStartRef.current = 0;
        appendObsLog('warn', `[scene-manager] ${ingestName} did not go live within ${checkWindowSec}s check window. Switching to offline scene.`);
        const offlineTarget = settings.obsOfflineSceneName || 'offline';
        lastBitrateStateRef.current = 'offline';
        switchSceneViaApi(offlineTarget);
        return;
      }

      const recThreshold = settings.obsRecoveryBitrateThreshold ?? 2000;
      const rttThreshold = settings.obsRttThreshold ?? 2500;
      const rttOk = !settings.rttTriggerEnabled || currentRtt === null || currentRtt < rttThreshold;
      const isIngestLive = currentBitrate !== null && currentBitrate >= recThreshold && rttOk && !isStale;

      if (isIngestLive) {
        const minDelayMs = (settings.obsStartingSceneMinDelaySeconds ?? 0) * 1000;
        if (elapsedMs >= minDelayMs) {
          startingCheckStartRef.current = 0;
          manualOverrideUntilRef.current = 0;
          lastBitrateStateRef.current = 'live';
          const targetLive = settings.obsLiveSceneName || 'live';
          appendObsLog('success', `[scene-manager] ${ingestName} is LIVE (${currentBitrate} kbps)! Switching from starting scene to '${targetLive}'.`);
          switchSceneViaApi(targetLive);
          return;
        }
      }

      // Still checking ingest feed on starting scene - NEVER auto-switch to offline or low
      return;
    }

    // 2. Leave OBS alone when streamer isn't live ("Only while streaming" setting)
    if (settings.obsSwitchOnlyWhileStreaming && !lastLoggedStateRef.current.isStreaming) {
      return;
    }

    // 3. Skip auto-switch while streamer has a manual scene switch active
    if (Date.now() < manualOverrideUntilRef.current) {
      console.log('[AUTO-SWITCH] Paused due to active manual scene switch override');
      return;
    }

    // 4. Skip auto-switch if OBS is currently on a special scene (Starting, Ending, Privacy, Refresh)
    const startingScene = (settings.obsStartingSceneName || 'starting').trim().toLowerCase();
    const endingScene = (settings.obsEndingSceneName || 'ending').trim().toLowerCase();
    const privacyScene = (settings.obsPrivacySceneName || 'privacy').trim().toLowerCase();
    const refreshScene = (settings.obsRefreshSceneName || 'refresh').trim().toLowerCase();

    const isSpecialScene = (
      activeScene === startingScene ||
      activeScene === endingScene ||
      activeScene === privacyScene ||
      activeScene === refreshScene ||
      activeScene === 'starting' ||
      activeScene === 'ending' ||
      activeScene === 'privacy' ||
      activeScene === 'refresh' ||
      activeScene.includes('starting') ||
      activeScene.includes('ending') ||
      activeScene.includes('priv') ||
      activeScene.includes('pause') ||
      (activeScene.includes('refresh') && !activeScene.includes('live'))
    );

    if (isSpecialScene) {
      return;
    }

    const liveScene = (settings.obsLiveSceneName || 'live').trim().toLowerCase();
    const lowScene = (settings.obsLowSceneName || 'low').trim().toLowerCase();
    const offlineScene = (settings.obsOfflineSceneName || 'offline').trim().toLowerCase();

    const isCurLive = !isSpecialScene && (activeScene === liveScene || (activeScene.includes('live') && !activeScene.includes('vertical')));
    const isCurLow = !isSpecialScene && (activeScene === lowScene || activeScene.includes('low'));
    const isCurOffline = !isSpecialScene && (activeScene === offlineScene || (activeScene.includes('offline') && !activeScene.includes('vertical')) || activeScene.includes('brb'));

    // If activeScene is recognized as an unmanaged custom scene, leave OBS alone!
    if (activeScene && !isCurLive && !isCurLow && !isCurOffline) {
      return;
    }

    const isAlreadyOnOffline = activeScene === offlineScene || activeScene.includes('offline') || activeScene.includes('brb');
    const isAlreadyOnLow = activeScene === lowScene || activeScene.includes('low');
    const isAlreadyOnLive = activeScene === liveScene || (activeScene.includes('live') && !activeScene.includes('vertical'));

    const canAutoSwitchNow = Date.now() - lastAutoSwitchActionAtRef.current >= 8000;

    // Auto-switch to offline scene (when stream is live/low or on live scene, AND Belabox is offline for required checks)
    if (canAutoSwitchNow && settings.obsAutoSwitchSceneToggle && settings.obsOfflineSceneName && hasFetchedStats) {
      const wasLiveOrLow = lastBitrateStateRef.current === 'live' || lastBitrateStateRef.current === 'low' || isCurLive || isCurLow;
      if (isOffline && (wasLiveOrLow || isCurLive || isCurLow) && consecutiveOfflineChecksRef.current >= requiredChecks && !isAlreadyOnOffline) {
        lastAutoSwitchActionAtRef.current = Date.now();
        console.log(`📡 Stream confirmed offline (${consecutiveOfflineChecksRef.current}/${requiredChecks} checks, bitrate=${currentBitrate}, rtt=${currentRtt}, stale=${isStale}), switching to: ${settings.obsOfflineSceneName}`);
        switchSceneViaApi(settings.obsOfflineSceneName).then(success => {
          if (success) lastBitrateStateRef.current = 'offline';
        });
        return;
      }
    }

    // Auto-switch to low bitrate scene (only after stream was live or active on live scene, AND required checks met)
    if (canAutoSwitchNow && settings.obsAutoSwitchSceneToggle && hasFetchedStats) {
      const lowSceneTarget = settings.obsLowSceneName || 'low';
      const wasLiveOrRecovering = lastBitrateStateRef.current === 'live' || isCurLive;
      if (isLow && (wasLiveOrRecovering || isCurLive) && consecutiveLowChecksRef.current >= requiredChecks && !isAlreadyOnLow && !isAlreadyOnOffline) {
        lastAutoSwitchActionAtRef.current = Date.now();
        console.log(`📡 Low trigger confirmed (${consecutiveLowChecksRef.current}/${requiredChecks} checks, bitrate=${currentBitrate}, rtt=${currentRtt}), switching to: ${lowSceneTarget}`);
        switchSceneViaApi(lowSceneTarget).then(success => {
          if (success) lastBitrateStateRef.current = 'low';
        });
        return;
      }
    }

    // Auto-switch to live scene (ONLY when recovering from low or offline)
    if (canAutoSwitchNow && settings.obsAutoSwitchSceneToggle && settings.obsLiveSceneName && hasFetchedStats) {
      const needsRecovery = !isSpecialScene && (lastBitrateStateRef.current === 'low' || lastBitrateStateRef.current === 'offline' || isCurLow || isCurOffline);
      const isInstantRecovery = settings.obsInstantRecovery !== false;
      const recoveryRequiredChecks = isInstantRecovery ? 1 : requiredChecks;
      if (isLive && (needsRecovery || isCurLow || isCurOffline) && consecutiveLiveChecksRef.current >= recoveryRequiredChecks && !isAlreadyOnLive) {
        lastAutoSwitchActionAtRef.current = Date.now();
        console.log(`📡 Stream recovered (${consecutiveLiveChecksRef.current}/${recoveryRequiredChecks} checks, bitrate=${currentBitrate}, rtt=${currentRtt}), recovering to: ${settings.obsLiveSceneName}`);
        switchSceneViaApi(settings.obsLiveSceneName).then(success => {
          if (success) lastBitrateStateRef.current = 'live';
        });
      }
    }
    
  }, [currentBitrate, currentRtt, bitrateUpdateTimestamp, settings.obsAutoSwitchSceneToggle, settings.obsOfflineSceneName, settings.obsLowSceneName, settings.obsLiveSceneName, settings.obsLowBitrateThreshold, settings.obsRecoveryBitrateThreshold, settings.obsOfflineBitrateThreshold, settings.obsRttThreshold, settings.obsRttRecoveryThreshold, settings.rttTriggerEnabled, obsConnected]);

  // RTIRL connection - use refs to avoid re-running on timezone/settings changes
  const updateMinimapVisibilityRef = useRef(updateMinimapVisibility);
  const settingsRef = useRef(settings);
  const updateTimezoneRef = useRef(updateTimezone);

  // Update refs when values change (needed for RTIRL listener closure)
  useEffect(() => {
    timezoneRef.current = timezone;
    updateMinimapVisibilityRef.current = updateMinimapVisibility;
    settingsRef.current = settings;
    updateTimezoneRef.current = updateTimezone;
  }, [timezone, updateMinimapVisibility, settings, updateTimezone]);




  // RTIRL connection - tracks registered key so runtime settings.rtirlPullKey overrides also attach after load
  const registeredRtirlKeyRef = useRef<string>('');
  const rtirlScriptLoadedRef = useRef<boolean>(false);

  useEffect(() => {
    const effectiveRtirlKey = (settings.rtirlPullKey || API_KEYS.RTIRL || '').trim();
    if (!effectiveRtirlKey) {
      return;
    }

    const setupRTIRLListener = () => {
      if (registeredRtirlKeyRef.current === effectiveRtirlKey) return;
      if (typeof window !== 'undefined' && window.RealtimeIRL) {
        registeredRtirlKeyRef.current = effectiveRtirlKey;

        try {
          window.RealtimeIRL.forPullKey(effectiveRtirlKey).addListener((p: unknown) => {
            try {
              if (!p || typeof p !== 'object') {
                return;
              }
              const payload = p as RTIRLPayload;

              // Extract GPS coordinates first (needed for logging and processing)
              const coords = extractCoordinates(payload);
              if (!coords) return;

              const [lat, lon] = coords;
              setMapCoords([lat, lon]);

              // Get GPS update timestamp from payload
              const payloadTimestamp = extractGpsTimestamp(payload);
              const now = Date.now();
              const timeSincePayload = now - payloadTimestamp;
              const isPayloadFresh = timeSincePayload <= GPS_FRESHNESS_TIMEOUT;

              // Log RTIRL payload for debugging (essential info only)
              OverlayLogger.overlay('RTIRL update received', {
                coordinates: { lat, lon },
                speed: payload.speed || 0,
                altitude: payload.altitude !== undefined ? payload.altitude : 'not provided',
                timestamp: payloadTimestamp,
                timestampAge: Math.round(timeSincePayload / 1000),
                timestampAgeMinutes: Math.round(timeSincePayload / 60000),
                isFresh: isPayloadFresh,
                reportedAt: (payload as { reportedAt?: number }).reportedAt,
                updatedAt: (payload as { updatedAt?: number }).updatedAt
              });

              // Handle timezone from RTIRL (lowest priority - will be overridden by LocationIQ/OpenWeatherMap)
              // Always update timezone from RTIRL when available, even when GPS is stale
              // This ensures time/date display works even when location/weather are hidden
              if (payload.location?.timezone) {
                // Update timezone even if we already have one - RTIRL provides current location timezone
                // This is important when GPS is stale but we still need accurate time display
                updateTimezoneRef.current(payload.location.timezone);
              }

              // Check if GPS data was stale BEFORE this update (for speed calculation)
              // Use GPS timestamp, not reception time, to handle network delays and RTIRL throttling
              const timeSinceLastGps = lastGpsUpdateTime.current > 0 ? (now - lastGpsUpdateTime.current) : Infinity;
              const wasGpsDataStale = timeSinceLastGps > GPS_STALE_TIMEOUT;

              // Update GPS timestamps AFTER checking for staleness
              const isFirstGpsUpdate = lastGpsUpdateTime.current === 0;
              lastGpsUpdateTime.current = now; // Track last GPS reception time for staleness detection
              lastGpsTimestamp.current = payloadTimestamp; // Track actual GPS timestamp from payload

              // Always use payload timestamp for freshness checks - GPS data age is what matters
              // Even if RTIRL is actively streaming, if the GPS reading itself is >15 minutes old, it's stale
              const isReceivingUpdates = !wasGpsDataStale || isFirstGpsUpdate; // Track if RTIRL is actively sending updates

              // Check if GPS update is fresh (for logging purposes only - no longer controls visibility)
              const isFresh = isGpsUpdateFresh(payloadTimestamp, now);

              // Get previous coordinates and GPS timestamp for speed calculation
              const prevCoords = lastCoords.current;
              const prevGpsTimestamp = lastGpsTimestamp.current;

              // Calculate speed from RTIRL payload and coordinates
              // Use payload timestamp for speed calculation (when GPS reading was taken)
              const speedKmh = calculateSpeed(
                payload,
                lat,
                lon,
                prevCoords,
                prevGpsTimestamp,
                payloadTimestamp, // Use payload timestamp for speed calculation
                wasGpsDataStale
              );
              const roundedSpeed = Math.round(speedKmh);

              setCurrentSpeed(roundedSpeed);
              lastSpeedGpsTimestamp.current = payloadTimestamp; // Track GPS timestamp, not reception time
              setSpeedUpdateTimestamp(now); // Trigger re-render

              // Extract altitude from RTIRL payload
              // RTIRL provides altitude as either a number or an object with EGM96/WGS84
              let altitudeValue: number | null = null;
              if (payload.altitude !== undefined) {
                if (typeof payload.altitude === 'number' && payload.altitude >= 0) {
                  altitudeValue = payload.altitude;
                } else if (typeof payload.altitude === 'object' && payload.altitude !== null) {
                  // Prefer EGM96 (more accurate for elevation above sea level), fallback to WGS84
                  const altitudeObj = payload.altitude as { EGM96?: number; WGS84?: number };
                  if (altitudeObj.EGM96 !== undefined && typeof altitudeObj.EGM96 === 'number' && altitudeObj.EGM96 >= 0) {
                    altitudeValue = altitudeObj.EGM96;
                  } else if (altitudeObj.WGS84 !== undefined && typeof altitudeObj.WGS84 === 'number' && altitudeObj.WGS84 >= 0) {
                    altitudeValue = altitudeObj.WGS84;
                  }
                }
              }

              if (altitudeValue !== null) {
                const roundedAltitude = Math.round(altitudeValue);
                setCurrentAltitude(roundedAltitude);
                lastAltitudeGpsTimestamp.current = payloadTimestamp; // Track GPS timestamp, not reception time
                setAltitudeUpdateTimestamp(now); // Trigger re-render
              }

              // Track speed readings for minimap visibility (need 3 consecutive readings > 5 km/h)
              if (settingsRef.current.minimapSpeedBased) {
                speedReadingsRef.current.push(roundedSpeed);
                // Keep only last 3 readings
                if (speedReadingsRef.current.length > 3) {
                  speedReadingsRef.current.shift(); // Remove oldest reading
                }
                // Reset low speed timer when we get a new GPS update (GPS is fresh)
                if (roundedSpeed > WALKING_PACE_THRESHOLD) {
                  lowSpeedStartTimeRef.current = null;
                }
              }

              // Store coordinates and timestamps for next speed calculation
              lastCoords.current = [lat, lon];
              setCurrentGpsCoords([lat, lon]);

              // Auto-capture initial journey start coordinates when Distance Tracker is enabled in Destination mode
              if (
                settingsRef.current.showDistanceTracker &&
                settingsRef.current.distanceMode === 'destination' &&
                settingsRef.current.autoSetStartOnGps !== false &&
                (settingsRef.current.startLat == null || settingsRef.current.startLon == null) &&
                !hasAutoSetStartCoordsRef.current
              ) {
                hasAutoSetStartCoordsRef.current = true;
                const capturedStartLat = parseFloat(lat.toFixed(5));
                const capturedStartLon = parseFloat(lon.toFixed(5));
                sessionStartCoordsRef.current = [capturedStartLat, capturedStartLon];
                setSettings(prev => ({
                  ...prev,
                  startLat: capturedStartLat,
                  startLon: capturedStartLon,
                  distanceCurrent: 0,
                }));
                fetch('/api/save-settings', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ settings: { startLat: capturedStartLat, startLon: capturedStartLon, distanceCurrent: 0 } })
                }).catch(err => OverlayLogger.error('Failed to save auto-captured start coords:', err));
                OverlayLogger.overlay(`Auto-captured journey start location from RealtimeIRL: ${capturedStartLat}, ${capturedStartLon}`);
              }
              // Update total distance if moving (ignore tiny <5m stationary GPS drift)
              if (prevCoords && roundedSpeed > 1) {
                const moved = distanceInMeters(lat, lon, prevCoords[0], prevCoords[1]);
                if (moved >= 5 && moved < 500) {
                  setTotalDistanceTracked(prev => prev + moved);
                }
              }
              lastCoordsTime.current = now; // Reception time (for staleness detection)
              // Note: lastGpsTimestamp.current is already updated above

              // Trigger minimap visibility update after GPS data is processed
              // This will check for movement and update minimap visibility accordingly
              try {
                updateMinimapVisibilityRef.current();
              } catch (error) {
                OverlayLogger.error('Failed to update minimap visibility', error);
                // Don't throw - allow overlay to continue functioning
              }

              // Only fetch location/weather if GPS is fresh - don't fetch when stale
              // Timezone will still be updated from RTIRL even when GPS is stale
              // But we still need to allow timezone updates from RTIRL, so don't return early
              // Instead, check isFresh before fetching location/weather below

              // Kick off location + weather fetches on coordinate updates with gating
              (async () => {
                const movedMeters = prevCoords ? distanceInMeters(lat, lon, prevCoords[0], prevCoords[1]) : Infinity;

                // Adaptive location update threshold based on speed
                // Use the newly calculated speed (roundedSpeed) instead of currentSpeed state
                // This avoids race condition where currentSpeed hasn't updated yet
                const speedForThreshold = roundedSpeed;
                const adaptiveLocationThreshold = speedForThreshold > 200
                  ? 1000  // 1km threshold for flights (>200 km/h)
                  : speedForThreshold > 50
                    ? 100  // 100m threshold for driving (50-200 km/h)
                    : 10; // 10m threshold for walking (<50 km/h)

                // Determine what needs to be fetched
                const weatherElapsed = now - lastWeatherTime.current;
                const locationElapsed = now - lastLocationTime.current;
                const meetsDistance = movedMeters >= adaptiveLocationThreshold;

                // Weather updates periodically based on Settings (default 5 minutes) regardless of movement
                // Also fetch if we don't have weather data yet or weather is getting stale
                const weatherUpdateIntervalMs = Math.max(1, Math.min(60, Number(settingsRef.current.weatherUpdateInterval) || 5)) * 60 * 1000;
                const hasWeatherData = lastSuccessfulWeatherFetch.current > 0;
                const weatherDataAge = hasWeatherData
                  ? now - lastSuccessfulWeatherFetch.current
                  : Infinity;
                const shouldFetchWeather = lastWeatherTime.current === 0 ||
                  weatherElapsed >= weatherUpdateIntervalMs ||
                  !hasWeatherData || // Fetch if no weather data
                  weatherDataAge >= WEATHER_DATA_VALIDITY_TIMEOUT; // Fetch if weather is stale

                // Location updates: respect API limits (1/sec + 5,000/day)
                // 
                // Rate limiting strategy uses TWO layers of protection:
                // 1. Time gate: Minimum 18 seconds between calls (ensures ~4,800 calls/day max, safely under 5,000/day limit)
                //    - Calculation: 5,000/day = ~208/hour = ~3.5/min = 1 call every ~17.3 seconds
                //    - Using 18 seconds provides safety margin
                // 2. Rate limiter: checkRateLimit('locationiq') enforces 1 call/second + daily counter
                //    - Prevents burst traffic if multiple GPS updates arrive quickly
                //    - Tracks daily usage and blocks if daily limit (4,500/day) is reached
                //
                // Why both? The time gate prevents excessive calls during normal operation, while the rate limiter
                // handles edge cases (rapid GPS updates, app restarts, etc.) and provides daily limit protection.
                // Also requires distance threshold to avoid unnecessary calls when stationary.
                // We need country name/flag even in custom location mode
                const LOCATION_MIN_INTERVAL = 18000; // 18 seconds minimum (safely under 5,000/day limit)
                const shouldFetchLocation = lastLocationTime.current === 0 ||
                  (locationElapsed >= LOCATION_MIN_INTERVAL && meetsDistance);

                // If settings just updated (hash changed), allow UI update but do not force API refetch here
                // API fetching remains purely based on the time/distance gates above

                // Fetch weather and location in parallel for faster loading
                // Only fetch if GPS is fresh - don't fetch location/weather when GPS is stale
                // Timezone will still be updated from RTIRL even when GPS is stale
                const promises: Promise<void>[] = [];

                // Fetch weather when needed (no GPS staleness check - always fetch when conditions are met)
                // Weather updates periodically (every 5 min) or when data is stale
                // Check rate limits: 50 per minute (well under 60/min free tier limit)
                const effectiveOpenWeatherKey = (settingsRef.current.openWeatherKey || API_KEYS.OPENWEATHER || '').trim();
                const needsTimezone = !isValidTimezone(timezoneRef.current);
                const shouldFetchWeatherNow = shouldFetchWeather && !!effectiveOpenWeatherKey &&
                  !weatherFetchInProgress.current && // Prevent concurrent weather fetches
                  checkRateLimit('openweathermap') && // Check rate limits before fetching
                  (shouldFetchWeather || needsTimezone); // Fetch if conditions met OR if we need timezone

                // Log weather fetch decision for debugging (only when actually fetching)
                if (shouldFetchWeather && !!effectiveOpenWeatherKey && shouldFetchWeatherNow) {
                  OverlayLogger.weather('Weather fetch check', {
                    willFetch: true,
                    reason: !checkRateLimit('openweathermap') ? 'rate limited' :
                      weatherFetchInProgress.current ? 'fetch in progress' :
                        needsTimezone ? 'timezone needed' :
                          shouldFetchWeather ? 'conditions met' : 'not needed',
                    needsTimezone,
                    weatherElapsed: Math.round(weatherElapsed / 1000),
                    weatherDataAge: hasWeatherData ? Math.round(weatherDataAge / 60000) : 'none'
                  });
                }

                if (shouldFetchWeatherNow) {
                  weatherFetchInProgress.current = true; // Mark as in progress
                  promises.push(
                    (async () => {
                      try {
                        const weatherResult = await safeApiCall(
                          () => fetchWeatherAndTimezoneFromOpenWeatherMap(lat!, lon!, effectiveOpenWeatherKey),
                          'Weather fetch'
                        );

                        lastWeatherTime.current = Date.now();
                        if (weatherResult && typeof weatherResult === 'object' && 'weather' in weatherResult) {
                          const result = weatherResult as {
                            weather?: WeatherData;
                            timezone?: string;
                            sunriseSunset?: SunriseSunsetData;
                          };

                          // Always update weather state when available (no GPS staleness check)
                          if (result.weather) {
                            updateWeather(result.weather);
                          } else {
                            OverlayLogger.warn('Weather result missing weather data');
                          }

                          // OpenWeatherMap timezone: Always update timezone even if GPS is stale
                          // LocationIQ will override with more accurate timezone if available
                          // This ensures timezone updates when moving to new locations and time/date display works
                          if (result.timezone) {
                            updateTimezone(result.timezone);
                          }

                          if (result.sunriseSunset) {
                            setSunriseSunset(result.sunriseSunset);
                            // Sunrise/sunset data is already logged by API logger, no need to duplicate
                          }
                        } else {
                          // OpenWeatherMap failed - don't clear existing weather, keep showing last known weather
                          // Only use fallback if we have no weather data at all
                          if (!weather) {
                            OverlayLogger.warn('OpenWeatherMap failed and no cached weather, using fallbacks');
                            const fallbackWeather = createWeatherFallback();
                            if (fallbackWeather) {
                              updateWeather(fallbackWeather);
                            }
                          } else {
                            OverlayLogger.warn('OpenWeatherMap failed, keeping existing weather data');
                          }

                          // Use fallback sunrise/sunset
                          const fallbackSunriseSunset = createSunriseSunsetFallback(timezone || undefined);
                          if (fallbackSunriseSunset) {
                            setSunriseSunset(fallbackSunriseSunset);
                          }
                        }
                      } catch (error) {
                        OverlayLogger.error('OpenWeatherMap API exception', error);
                      } finally {
                        weatherFetchInProgress.current = false; // Always clear flag, even on error
                      }
                    })()
                  );
                }

                // Only fetch location if GPS is fresh - don't fetch when stale
                const shouldFetchLocationNow = shouldFetchLocation && !locationFetchInProgress.current; // Prevent concurrent location fetches

                if (shouldFetchLocationNow) {
                  locationFetchInProgress.current = true; // Mark as in progress
                  promises.push(
                    (async () => {
                      try {
                        // Capture request timestamp to prevent race conditions
                        // If multiple requests are in flight, only use the most recent result
                        const requestTimestamp = Date.now();

                        let loc: LocationData | null = null;

                        // Fetch location from LocationIQ
                        let locationIQWas404 = false;
                        let locationIQRateLimited = false;

                        const effectiveLocationIqKey = (settingsRef.current.locationIqKey || API_KEYS.LOCATIONIQ || '').trim();
                        if (effectiveLocationIqKey) {
                          // Check rate limits: 1 per second + 5,000 per day
                          if (checkRateLimit('locationiq')) {
                            const locationResult = await safeApiCall(
                              () => fetchLocationFromLocationIQ(lat!, lon!, effectiveLocationIqKey),
                              'LocationIQ fetch'
                            );
                            if (locationResult && typeof locationResult === 'object' && 'location' in locationResult) {
                              const result = locationResult as { location: LocationData | null; was404: boolean };
                              loc = result.location;
                              locationIQWas404 = result.was404;
                            }
                          } else {
                            // Rate limited - don't use fallback yet, wait for next update
                            locationIQRateLimited = true;
                            OverlayLogger.location('LocationIQ rate limited, skipping fetch - will retry on next GPS update');
                          }
                        }

                        // Only update if this is still the most recent request
                        // Prevents race conditions where older requests complete after newer ones
                        if (requestTimestamp >= lastLocationTime.current) {
                          lastLocationTime.current = requestTimestamp;

                          // Check if LocationIQ returned useful data (more than just country)
                          const hasUsefulData = loc && (
                            loc.city || loc.town || loc.village || loc.municipality ||
                            loc.neighbourhood || loc.suburb || loc.district
                          );

                          const hasCountryData = loc && loc.country;

                          if (loc && hasUsefulData) {
                            // Full location data available - use it
                            // Use settingsRef to get the current settings value (not stale closure value)
                            const currentDisplayMode = settingsRef.current.locationDisplay;
                            const formatted = formatLocation(loc, currentDisplayMode);
                            lastRawLocation.current = loc;

                            // Only update if we have something meaningful to display
                            // Check for non-empty strings (not just truthy, since empty string is falsy)
                            if (formatted.primary.trim() || formatted.secondary) {
                              // Log location updates (only when actually updating)
                              OverlayLogger.location('Location updated from fresh RTIRL data', {
                                mode: currentDisplayMode,
                                primary: formatted.primary.trim() || 'none',
                                secondary: formatted.secondary || 'none'
                              });
                              updateLocation({
                                primary: formatted.primary.trim() || '',
                                secondary: formatted.secondary,
                                countryCode: loc.countryCode || ''
                              });
                              setHasIncompleteLocationData(false);
                            }

                            // PRIORITY: LocationIQ timezone is ALWAYS preferred (accurate IANA timezone)
                            // Always update timezone from LocationIQ when available, even if we already have one
                            // This ensures timezone updates correctly when moving between locations
                            if (loc.timezone) {
                              OverlayLogger.location('Updating timezone from LocationIQ', {
                                timezone: loc.timezone,
                                previousTimezone: timezoneRef.current
                              });
                              updateTimezone(loc.timezone);
                            }
                            // Note: If LocationIQ doesn't provide timezone, OpenWeatherMap will set it as fallback
                          } else if (hasCountryData) {
                            // Only country data available
                            // If LocationIQ returned a country, we're on land (not in water)
                            // LocationIQ doesn't return country data for open water coordinates
                            const rawCountryName = loc!.country?.trim() || '';
                            const countryCode = loc!.countryCode || '';

                            // If we only have country name but no country code, hide the entire top-right section
                            // This avoids showing incomplete data - better to hide than show without flag
                            if (!countryCode) {
                              OverlayLogger.warn('LocationIQ returned only country data without country code - hiding top-right section', {
                                country: rawCountryName
                              });
                              // Clear location and mark as incomplete to hide the entire section
                              setLocation(null);
                              setHasIncompleteLocationData(true);
                              // Don't update lastSuccessfulLocationFetch - we're hiding, not caching
                            } else if (rawCountryName) {
                              // We have both country name and code - safe to display
                              setHasIncompleteLocationData(false);
                              // We have both country name and code - safe to display
                              OverlayLogger.warn('LocationIQ returned only country data, using country name');
                              // Format country name (e.g., "United States of America" -> "USA")
                              const formattedCountryName = formatCountryName(rawCountryName, countryCode);
                              updateLocation({
                                primary: formattedCountryName,
                                secondary: undefined,
                                countryCode: countryCode
                              });
                            }

                            // Use timezone if available
                            if (loc!.timezone) {
                              updateTimezone(loc!.timezone);
                            }
                          } else if (!locationIQRateLimited) {
                            // LocationIQ failed completely (not rate-limited), use country-only fallback
                            // Never show coordinates - only show country if estimable, or ocean names if on water
                            OverlayLogger.warn('LocationIQ failed, using country-only fallback');

                            const fallbackLocation = createLocationWithCountryFallback(lat!, lon!, locationIQWas404);
                            if (fallbackLocation.secondary || (fallbackLocation.primary && fallbackLocation.primary.trim())) {
                              updateLocation({
                                primary: fallbackLocation.primary.trim() || '',
                                secondary: fallbackLocation.secondary,
                                countryCode: fallbackLocation.countryCode || ''
                              });
                              setHasIncompleteLocationData(false);
                              // IMPORTANT: Don't update lastRawLocation.current with fallback data
                              // This ensures settings changes don't try to format incomplete country-only data
                              // Only update lastRawLocation when we have full location data from LocationIQ
                            }
                            // If no country can be estimated and not on water, don't update location (keep existing or blank)
                          }
                          // If rate-limited, don't update location - keep existing location or wait for next update
                          // If fetch failed, don't clear location - keep showing last known location
                          // IMPORTANT: lastRawLocation.current is only updated when we have full location data (line 1391)
                          // This ensures settings changes can properly re-format location data
                        } // End of race condition check
                      } catch (error) {
                        OverlayLogger.error('Location fetch error', { error });
                      } finally {
                        locationFetchInProgress.current = false; // Always clear flag, even on error
                      }
                    })()
                  );
                }

                // Wait for all parallel requests to complete
                if (promises.length > 0) {
                  await Promise.all(promises);
                }
              })();
            } catch (error) {
              OverlayLogger.error('RTIRL listener error', error);
            }
          });
        } catch (error) {
          OverlayLogger.error('Failed to register RTIRL listener', error);
        }
      }
    };

    // Check if RTIRL is already loaded
    if (typeof window !== 'undefined' && window.RealtimeIRL) {
      setupRTIRLListener();
    } else if (!rtirlScriptLoadedRef.current) {
      rtirlScriptLoadedRef.current = true;
      // Load RTIRL script if not already loaded
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/@rtirl/api@latest/lib/index.min.js';
      script.async = true;
      script.onerror = () => {
        rtirlScriptLoadedRef.current = false;
        OverlayLogger.error('Failed to load RTIRL script');
      };
      script.onload = () => {
        setupRTIRLListener();
      };
      document.body.appendChild(script);
    }

    return () => {
      registeredRtirlKeyRef.current = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.rtirlPullKey]);

  // Immediate weather fetch fallback when Show Weather is enabled (uses live GPS, last coords, or saved start coords)
  useEffect(() => {
    if (!settings.showWeather) return;
    const effectiveOpenWeatherKey = (settings.openWeatherKey || API_KEYS.OPENWEATHER || '').trim();
    if (!effectiveOpenWeatherKey) return;

    const now = Date.now();
    const weatherUpdateIntervalMs = Math.max(1, Math.min(60, Number(settings.weatherUpdateInterval) || 5)) * 60 * 1000;
    const isWeatherFresh = weather && lastSuccessfulWeatherFetch.current > 0 && (now - lastSuccessfulWeatherFetch.current) < weatherUpdateIntervalMs;
    if (isWeatherFresh || weatherFetchInProgress.current) return;

    const coords: [number, number] | null =
      mapCoords ||
      lastCoords.current ||
      (typeof settings.startLat === 'number' && typeof settings.startLon === 'number'
        ? [settings.startLat, settings.startLon]
        : null);
    if (!coords) return;
    if (!checkRateLimit('openweathermap')) return;

    weatherFetchInProgress.current = true;
    safeApiCall(
      () => fetchWeatherAndTimezoneFromOpenWeatherMap(coords[0], coords[1], effectiveOpenWeatherKey),
      'Weather fallback fetch'
    )
      .then((weatherResult) => {
        lastWeatherTime.current = Date.now();
        if (weatherResult && typeof weatherResult === 'object' && 'weather' in weatherResult) {
          const result = weatherResult as {
            weather?: WeatherData;
            timezone?: string;
            sunriseSunset?: SunriseSunsetData;
          };
          if (result.weather) updateWeather(result.weather);
          if (result.timezone) updateTimezone(result.timezone);
          if (result.sunriseSunset) setSunriseSunset(result.sunriseSunset);
        }
      })
      .catch((err) => {
        OverlayLogger.error('Weather fallback fetch failed', err);
      })
      .finally(() => {
        weatherFetchInProgress.current = false;
      });
  }, [
    settings.showWeather,
    settings.weatherUpdateInterval,
    settings.openWeatherKey,
    settings.startLat,
    settings.startLon,
    mapCoords,
    weather,
    updateWeather,
    updateTimezone,
  ]);

  // Preview detection, fast fade-in, and responsive mobile portrait/landscape 16:9 canvas fit
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const previewFlag = params.get('preview') === '1';
    const demoFlag = params.get('demo') === '1';
    setIsPreviewMode(previewFlag);
    setIsDemoPreview(demoFlag);

    if (demoFlag) {
      setLocation({
        primary: 'Midtown Manhattan',
        secondary: 'New York',
        countryCode: 'US',
      });
      setWeather({
        temp: 22,
        desc: 'partly cloudy',
        id: 802,
        feelsLike: 23,
        windSpeedMs: 5.5,
      });
      setTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York');
      setCurrentSpeed(18);
      setCurrentAltitude(42);
      setCurrentBitrate(4500);
      setMapCoords([40.7549, -73.9840]);
    } else if (previewFlag) {
      setTimezone((prev) => prev || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York');
    }

    const isTouchOrMobile =
      typeof window !== 'undefined' &&
      (window.innerWidth <= 1024 || window.matchMedia?.('(pointer: coarse)')?.matches);

    if (previewFlag && isTouchOrMobile) {
      document.body.classList.add('overlay-preview-mobile');
    }

    const updateMobileCanvasFit = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const isInIframe = window.self !== window.top;
      const isObs = typeof (window as unknown as { obsstudio?: unknown }).obsstudio !== 'undefined';

      // When opened directly on mobile (portrait OR horizontal landscape), scale the full 1920x1080 canvas cleanly
      if (!isObs && !isInIframe && (vw <= 1024 || vh <= 560)) {
        const fitScale = Math.min(vw / 1920, vh / 1080);
        setMobileCanvasStyle({
          width: '1920px',
          height: '1080px',
          position: 'fixed',
          top: '50%',
          left: '50%',
          right: 'auto',
          bottom: 'auto',
          padding: '24px',
          transform: `translate(-50%, -50%) scale(${fitScale})`,
          transformOrigin: 'center center',
        });
      } else {
        setMobileCanvasStyle({});
      }
    };

    updateMobileCanvasFit();
    window.addEventListener('resize', updateMobileCanvasFit);
    window.addEventListener('orientationchange', updateMobileCanvasFit);

    const fadeInTimer = setTimeout(() => {
      setOverlayVisible(true);
    }, previewFlag ? 120 : 2000);

    return () => {
      clearTimeout(fadeInTimer);
      document.body.classList.remove('overlay-preview-mobile');
      window.removeEventListener('resize', updateMobileCanvasFit);
      window.removeEventListener('orientationchange', updateMobileCanvasFit);
    };
  }, []); // Run once on mount

  // Load cached state (location, weather, timezone) on mount to prevent empty overlay on refresh
  useEffect(() => {
    try {
      const cached = localStorage.getItem(CACHED_STATE_KEY);
      if (cached) {
        const data = JSON.parse(cached);
        // Only restore if valid
        if (data.location) {
          // Only restore location if we have at least a country
          if (data.location.primary || (data.location.secondary && data.location.secondary.trim())) {
            setLocation(data.location);
            OverlayLogger.overlay('Restored location from cache', data.location);
          }
        }
        if (data.weather) {
          setWeather(data.weather);
          OverlayLogger.overlay('Restored weather from cache', data.weather);
        }
        if (data.timezone) {
          // Restore timezone immediately so time displays correctly
          setTimezone(data.timezone);
          OverlayLogger.overlay('Restored timezone from cache', { timezone: data.timezone });
        }
      }
    } catch (e) {
      OverlayLogger.warn('Failed to load cached state', e);
    }
  }, []);

  // Persist critical state (location, weather, timezone) to localStorage (skip during sample preview)
  useEffect(() => {
    if (isDemoPreview) return;
    try {
      // Only save if we have at least some data
      if (!location && !weather && !timezone) return;

      const cacheData = {
        location,
        weather,
        timezone,
        timestamp: Date.now()
      };
      localStorage.setItem(CACHED_STATE_KEY, JSON.stringify(cacheData));
    } catch (e) {
      // silent fail for quota exceeded etc
    }
  }, [location, weather, timezone, isDemoPreview]);

  // Memoized display values
  // IMPORTANT: This memo re-formats location from raw data when settings change
  // This ensures location display updates immediately when settings change, even if location state hasn't updated yet
  const locationDisplay = useMemo(() => {
    if (settings.locationDisplay === 'hidden') {
      return null;
    }

    if (settings.locationDisplay === 'custom') {
      return {
        primary: settings.customLocation?.trim() || '',
        secondary: location?.secondary, // Secondary line (city/state/country) - in custom mode this shows the actual country name
        countryCode: location?.countryCode?.toUpperCase()
      };
    }

    // If we have raw location data, re-format it with current settings to ensure display mode changes are reflected immediately
    // This handles the case where settings change but location state hasn't updated yet
    const hasCompleteLocationData = lastRawLocation.current && (
      lastRawLocation.current.city ||
      lastRawLocation.current.town ||
      lastRawLocation.current.village ||
      lastRawLocation.current.municipality ||
      lastRawLocation.current.neighbourhood ||
      lastRawLocation.current.suburb ||
      lastRawLocation.current.district
    );

    if (hasCompleteLocationData) {
      try {
        const formatted = formatLocation(lastRawLocation.current, settings.locationDisplay);
        // Return formatted location with current settings
        return {
          primary: formatted.primary || '',
          secondary: formatted.secondary,
          countryCode: formatted.countryCode?.toUpperCase()
        };
      } catch (error) {
        // If formatting fails, fall back to location state
        OverlayLogger.warn('Location formatting failed in memo, using location state', { error });
      }
    }

    // Fallback to location state if no raw data or formatting failed
    // Show location data if available
    // For 'country' mode, primary will be empty but secondary field will have the country name
    if (location && (location.primary || location.secondary)) {
      return {
        ...location,
        countryCode: location.countryCode?.toUpperCase()
      };
    }

    // No location data yet - return null so UI stays blank
    return null;
  }, [location, settings.locationDisplay, settings.customLocation]);

  const locationDisplayRef = useRef<any>(null);
  useEffect(() => {
    locationDisplayRef.current = locationDisplay;
  }, [locationDisplay]);


  // Accurate day/night check using OpenWeatherMap sunrise/sunset data
  // Memoized to avoid recalculating on every render
  const isNightTime = useMemo((): boolean => {
    if (!sunriseSunset) {
      // Fallback to simple time-based check if no API data
      OverlayLogger.warn('No sunrise/sunset data available, using fallback detection');
      return isNightTimeFallback(timezone || undefined);
    }

    try {
      const now = new Date();
      const sunriseUTC = new Date(sunriseSunset.sunrise);
      const sunsetUTC = new Date(sunriseSunset.sunset);

      // Get current time components in the location's timezone
      const tz = timezone || 'UTC';
      const currentHour = parseInt(now.toLocaleString('en-US', { timeZone: tz, hour: '2-digit', hour12: false }));
      const currentMinute = parseInt(now.toLocaleString('en-US', { timeZone: tz, minute: '2-digit' }));
      const sunriseHour = parseInt(sunriseUTC.toLocaleString('en-US', { timeZone: tz, hour: '2-digit', hour12: false }));
      const sunriseMin = parseInt(sunriseUTC.toLocaleString('en-US', { timeZone: tz, minute: '2-digit' }));
      const sunsetHour = parseInt(sunsetUTC.toLocaleString('en-US', { timeZone: tz, hour: '2-digit', hour12: false }));
      const sunsetMin = parseInt(sunsetUTC.toLocaleString('en-US', { timeZone: tz, minute: '2-digit' }));

      // Convert to minutes since midnight for comparison
      const currentMinutes = currentHour * 60 + currentMinute;
      const sunriseMinutes = sunriseHour * 60 + sunriseMin;
      const sunsetMinutes = sunsetHour * 60 + sunsetMin;

      return currentMinutes < sunriseMinutes || currentMinutes > sunsetMinutes;
    } catch (error) {
      OverlayLogger.error('Day/night calculation error', error);
      return false;
    }
  }, [sunriseSunset, timezone]);

  // Get weather icon based on description and time of day
  // Returns emoji string
  const getWeatherIcon = useCallback((desc: string, showForAllConditions: boolean = false, isNight: boolean = false): string | null => {
    const d = desc.toLowerCase();

    // Hide icon for clear/partly cloudy conditions unless showing all conditions
    if (!showForAllConditions && (d.includes('clear') || d.includes('sunny') || d.includes('partly') || d.includes('few clouds'))) {
      return null;
    }

    // Map conditions to emojis with day/night variants
    if (d.includes('clear') || d.includes('sunny')) {
      return isNight ? '🌙' : '☀️';
    }
    if (d.includes('rain') || d.includes('drizzle')) {
      return '🌧️';
    }
    if (d.includes('storm') || d.includes('thunder')) {
      return '⛈️';
    }
    if (d.includes('snow')) {
      return '❄️';
    }
    if (d.includes('fog') || d.includes('mist') || d.includes('haze')) {
      return '🌫️';
    }
    if (d.includes('wind')) {
      return '💨';
    }
    if (d.includes('cloud') || d.includes('partly') || d.includes('few clouds')) {
      // Partly cloudy: sun behind cloud during day, just cloud at night (no single moon+cloud emoji)
      if (d.includes('partly') || d.includes('few clouds')) {
        return isNight ? '☁️' : '⛅';
      }
      return '☁️'; // Full clouds
    }

    // Default fallback
    return isNight ? '🌙' : '☀️';
  }, []);

  // Check if weather condition is notable (affects IRL streaming)
  const isNotableWeatherCondition = useCallback((desc: string): boolean => {
    const d = desc.toLowerCase();

    // Notable conditions that affect IRL streaming
    return (
      d.includes('rain') ||
      d.includes('drizzle') ||
      d.includes('storm') ||
      d.includes('thunder') ||
      d.includes('snow') ||
      d.includes('sleet') ||
      d.includes('hail') ||
      d.includes('fog') ||
      d.includes('mist') ||
      d.includes('haze') ||
      d.includes('wind') ||
      d.includes('gale') ||
      d.includes('hurricane') ||
      d.includes('typhoon') ||
      d.includes('tornado') ||
      d.includes('blizzard') ||
      d.includes('freezing') ||
      d.includes('extreme')
    );
  }, []);


  const weatherDisplay = useMemo(() => {
    const warningsEnabled = settings.showWeatherWarnings !== false;
    const isPreviewingWarnings = warningsEnabled && Boolean(settings.weatherWarningPreview);

    if (!weather) {
      if (isPreviewingWarnings) {
        const previewWarnings = buildWeatherWarnings(null, {
          sensitivity: settings.weatherWarningSensitivity,
          temperatureUnit: settings.temperatureUnit,
          preview: true,
        });
        return {
          temperature: settings.temperatureUnit === 'F' ? '⛈️ 96°F' : '⛈️ 36°C (96°F)',
          icon: settings.weatherConditionDisplay === 'hidden' ? null : '⛈️',
          description: settings.weatherConditionDisplay === 'hidden' ? null : 'Severe Storm (Preview)',
          tempColor: '#f87171',
          warnings: previewWarnings,
        };
      }
      // No weather data - return null (no logging to reduce console spam)
      return null;
    }

    // Determine if icon and description should be shown based on display mode
    let showIcon = false;
    let showDescription = false;

    if (settings.weatherConditionDisplay === 'always') {
      // Always show icon and description
      showIcon = true;
      showDescription = true;
    } else if (settings.weatherConditionDisplay === 'auto') {
      // Only show for notable conditions
      const isNotable = isNotableWeatherCondition(weather.desc);
      showIcon = isNotable;
      showDescription = isNotable;
    }
    // 'hidden' mode: showIcon and showDescription remain false

    const icon = showIcon ? getWeatherIcon(weather.desc, settings.weatherConditionDisplay === 'always', isNightTime) : null;
    const description = showDescription ? weather.desc : null;

    const tempF = celsiusToFahrenheit(weather.temp);
    // Color: red if hot (≥80°F), blue if cold (≤45°F), white in between
    const tempColor: string =
      tempF >= 80 ? `hsl(${Math.max(0, 10 - (tempF - 80) * 0.3)}, 100%, 60%)` :
      tempF <= 45 ? `hsl(${Math.min(220, 195 + (45 - tempF) * 0.6)}, 100%, 65%)` :
      '#ffffff';

    const tempEmoji = getWeatherIcon(weather.desc, true, isNightTime) || '';

    const warnings = warningsEnabled
      ? buildWeatherWarnings(weather, {
          sensitivity: settings.weatherWarningSensitivity,
          temperatureUnit: settings.temperatureUnit,
          preview: isPreviewingWarnings,
        })
      : [];

    const temperatureStr = (settings.temperatureUnit ?? 'both') === 'F'
      ? `${tempEmoji} ${tempF}°F`.trim()
      : `${tempEmoji} ${weather.temp}°C (${tempF}°F)`.trim();

    return {
      temperature: temperatureStr,
      icon,
      description,
      tempColor,
      warnings,
    };
  }, [
    weather,
    settings.weatherConditionDisplay,
    settings.temperatureUnit,
    settings.showWeatherWarnings,
    settings.weatherWarningSensitivity,
    settings.weatherWarningPreview,
    getWeatherIcon,
    isNotableWeatherCondition,
    isNightTime,
  ]);

  const weatherDisplayRef = useRef<any>(null);
  useEffect(() => {
    weatherDisplayRef.current = weatherDisplay;
  }, [weatherDisplay]);

  // Animated speed value - counts through each integer (50, 51, 52...) - faster for responsiveness
  const displayedSpeed = useAnimatedValue(currentSpeed, {
    ...SPEED_ANIMATION,
    allowNull: false,
  }) ?? 0;

  // Animated altitude value - counts through each integer (100, 101, 102...) - slower, more contemplative
  const displayedAltitude = useAnimatedValue(currentAltitude, {
    ...ELEVATION_ANIMATION,
    allowNull: true,
  });

  // Animated bitrate value - counts through each integer
  const displayedBitrate = useAnimatedValue(currentBitrate, {
    ...BITRATE_ANIMATION,
    allowNull: true,
  });

  // Altitude display logic - hybrid change + rate detection for notable elevation
  const altitudeDisplay = useMemo(() => {
    // Hide if no altitude data
    if (currentAltitude === null || displayedAltitude === null) {
      return null;
    }

    // Check display mode first
    if (settings.altitudeDisplay === 'hidden') {
      return null;
    }

    // "Always" mode: show regardless of staleness or notable changes
    if (settings.altitudeDisplay === 'always') {
      const altitudeM = displayedAltitude;
      const altitudeFt = metersToFeet(altitudeM);
      return { value: altitudeM, formatted: `${altitudeM.toLocaleString()} m (${altitudeFt.toLocaleString()} ft)` };
    }

    // "Auto" mode: show only when above notable elevation threshold (e.g., mountains/hills)
    if (settings.altitudeDisplay === 'auto') {
      const now = Date.now();

      // Check GPS staleness - hide if GPS data is older than 1 minute
      const timeSinceAltitudeUpdate = lastAltitudeGpsTimestamp.current > 0 ? (now - lastAltitudeGpsTimestamp.current) : Infinity;
      const ALTITUDE_STALE_TIMEOUT = 60 * 1000; // 1 minute
      const isAltitudeStale = timeSinceAltitudeUpdate > ALTITUDE_STALE_TIMEOUT;

      // Hide if stale
      if (isAltitudeStale) {
        return null;
      }

      // Show only if elevation is above threshold (notable elevation like mountains/hills)
      // 500m threshold filters out almost all major cities, only shows notable mountains/hills
      const ELEVATION_THRESHOLD = 500; // meters
      if (currentAltitude < ELEVATION_THRESHOLD) {
        return null;
      }
    }

    // Show altitude (auto mode with notable change detected)
    const altitudeM = displayedAltitude;
    const altitudeFt = metersToFeet(altitudeM);
    return { value: altitudeM, formatted: `${altitudeM.toLocaleString()} m (${altitudeFt.toLocaleString()} ft)` };
  }, [currentAltitude, displayedAltitude, settings.altitudeDisplay]);

  // Speed display logic
  const speedDisplay = useMemo(() => {
    // Check display mode first
    if (settings.speedDisplay === 'hidden') {
      return null;
    }

    // Check staleness only for "auto" mode - "always" mode shows even if stale
    if (settings.speedDisplay === 'auto') {
      const now = Date.now();
      // Use GPS timestamp for staleness check (not reception time) - works correctly when stationary
      const timeSinceSpeedUpdate = lastSpeedGpsTimestamp.current > 0 ? (now - lastSpeedGpsTimestamp.current) : Infinity;
      const isSpeedStale = timeSinceSpeedUpdate > GPS_STALE_TIMEOUT; // 10 seconds

      // Hide if stale (regardless of speed value)
      if (isSpeedStale) {
        return null;
      }

      // Auto mode: show if >= 10 km/h (above walking pace)
      if (currentSpeed < 10) {
        return null;
      }
    }

    // Show speed (either always mode, or auto mode with speed >= 10 km/h)
    // In always mode, show even if speed is 0
    const speedKmh = displayedSpeed;
    const speedMph = kmhToMph(speedKmh);
    return { value: speedKmh, formatted: `${Math.round(speedKmh)} km/h (${Math.round(speedMph)} mph)` };
  }, [currentSpeed, displayedSpeed, settings.speedDisplay]);

  // Bitrate display logic
  const bitrateDisplay = useMemo(() => {
    // We always compute this so that the Low Bitrate Alert works independently of the widget visibility
    const staleThresholdMs = settings.obsAutoSwitchSceneToggle ? 3500 : 10000;
    const isStale = bitrateUpdateTimestamp > 0 && (Date.now() - bitrateUpdateTimestamp) > staleThresholdMs;
    const bitrate = displayedBitrate !== null ? displayedBitrate : (currentBitrate || 0);
    const rtt = currentRtt;

    let formatted = `${bitrate.toLocaleString()} Kbps`;
    if (rtt !== null && rtt !== undefined) {
      formatted += ` / ${rtt}ms`;
    }

    const criticalThreshold = settings.criticalBitrateThreshold ?? 900;
    const lowThreshold = settings.lowBitrateThreshold ?? 1300;
    
    // Treat stale data as 0 bitrate for warnings
    const effectiveBitrate = (isStale && settings.bitrateDisplay === 'auto') ? 0 : bitrate;

    return {
      value: bitrate,
      formatted,
      isStale,
      warningLevel: (effectiveBitrate <= 0) ? 'none' : (effectiveBitrate < criticalThreshold ? 'red' : (effectiveBitrate < lowThreshold ? 'yellow' : 'none'))
    };
  }, [currentBitrate, displayedBitrate, currentRtt, settings.bitrateDisplay, bitrateUpdateTimestamp, settings.lowBitrateThreshold, settings.criticalBitrateThreshold]);

  // Periodic bitrate stats fetcher (supports Auto Belabox SRT + RIST, IRLStudio Cloud Push, Belabox-only, or RIST-only)
  useEffect(() => {
    const ingestCfg = getIngestConfigSummary(settings);

    console.log(
      `📡 Bitrate monitor started (mode=${ingestCfg.mode}` +
      `${ingestCfg.belaboxUrl ? `, belabox=configured` : ''}` +
      `${ingestCfg.ristUrl ? `, rist=${ingestCfg.ristUrl}` : ', rist=cloud-push(/api/rist-stats)'})`
    );

    let isActive = true;
    let isFetching = false;
    let lastFetchAt = 0;

    const fetchStats = async (force = false) => {
      if (!isActive || isFetching) return;
      const now = Date.now();
      // Resource & KV optimization:
      // - When LIVE: poll every 3s for fast low-bitrate alerts & scene switching
      // - When OFFLINE (>= 3 checks) & OBS is NOT streaming: back off to 30s (saves ~85% KV reads while idle!)
      // - When OFFLINE & OBS IS streaming (or checking go-live): check every 5s for fast recovery
      const isObsActivelyStreaming = Boolean(lastLoggedStateRef.current.isStreaming) || startingCheckStartRef.current > 0;
      if (!force) {
        if (consecutiveBitrateFailuresRef.current >= 3) {
          const offlineBackoffMs = isObsActivelyStreaming ? 5000 : 30000;
          if (now - lastFetchAt < offlineBackoffMs) return;
        } else if (now - lastFetchAt < 3000) {
          return;
        }
      }
      isFetching = true;
      lastFetchAt = now;

      try {
        const stats = await fetchActiveIngestStats(settings, {
          allowCloudRistFallback: true,
          mirrorLocalRistToCloud: true,
        });

        if (isActive) {
          const isLive = Boolean(stats && stats.bitrateKbps > 0);

          if (isLive && stats) {
            setCurrentBitrate(stats.bitrateKbps);
            setCurrentRtt(stats.rttMs ?? null);
            setActiveIngestProtocol(stats.protocol);
            activeIngestRef.current = {
              bitrateKbps: stats.bitrateKbps,
              rttMs: stats.rttMs ?? null,
              protocol: stats.protocol,
              quality: stats.quality,
              activeLinks: stats.activeLinks,
            };
            setBitrateUpdateTimestamp(Date.now());
            consecutiveBitrateFailuresRef.current = 0;
          } else {
            consecutiveBitrateFailuresRef.current++;
            setCurrentBitrate(0);
            setCurrentRtt(null);
            if (stats?.protocol) {
              setActiveIngestProtocol(stats.protocol);
            }
            activeIngestRef.current = {
              bitrateKbps: 0,
              rttMs: null,
              protocol: stats?.protocol ?? activeIngestRef.current.protocol,
            };
            setBitrateUpdateTimestamp(Date.now());
          }
        }
      } catch {
        // Ignore transient fetch errors
      } finally {
        isFetching = false;
      }
    };

    fetchStats(true);
    const stopBitrateInterval = createUnthrottledInterval(() => fetchStats(false), 2500);

    return () => {
      isActive = false;
      stopBitrateInterval();
    };
  }, [
    settings.belaboxPublisherKey,
    settings.belaboxUrl,
    settings.bitrateSourceMode,
    settings.ristStatsUrl,
    settings.ristStreamName,
    settings.ristMultipath,
  ]);

  // Shared Bitrate JSX to avoid duplication
  // Handle Bitrate display visibility independently
  const isBitrateVisible = bitrateDisplay && settings.bitrateDisplay !== 'hidden' && (
    settings.bitrateDisplay === 'always' || 
    (settings.bitrateDisplay === 'auto' && bitrateDisplay.value > 0 && !bitrateDisplay.isStale)
  );
  
  const bitrateJSX = isBitrateVisible && (
    <div
      className="bitrate-container movement-data-line"
      style={{
        opacity: 1, // Let React mounting handle visibility, avoid OBS height/opacity animation bugs
        height: 'auto',
      }}
    >
      <div className={`weather-temperature bitrate-text ${bitrateDisplay.warningLevel === 'red' ? 'bitrate-warning-red' :
        bitrateDisplay.warningLevel === 'yellow' ? 'bitrate-warning-yellow' : ''
        }`}>
        {bitrateDisplay.formatted}
      </div>
    </div>
  );

  // Shared rendering logic for time and date
  const renderTimeDateContent = (isRightAligned: boolean) => (
    <>
      {isValidTimezone(timezone) && timeDisplay.time && (settings.showTime ?? true) && (
        <div className={`time time-line ${!isRightAligned ? 'time-left' : ''}`} style={isRightAligned ? { justifyContent: 'flex-end', width: '100%' } : { width: '100%' }}>
          <div className="time-display" style={isRightAligned ? { justifyContent: 'flex-end' } : {}}>
            <span className="time-value">{timeDisplay.time.split(' ')[0]}</span>
            <span className="time-period">{timeDisplay.time.split(' ')[1]}</span>
          </div>
        </div>
      )}
      {isValidTimezone(timezone) && timeDisplay.date && (settings.showDate ?? true) && (
        <div className={`date date-line ${!isRightAligned ? 'date-left' : ''}`} style={isRightAligned ? { textAlign: 'right', width: '100%' } : { width: '100%' }}>{timeDisplay.date}</div>
      )}
      {(settings.pulsoidToken || API_KEYS.PULSOID) && (
        <ErrorBoundary fallback={<div className="heart-rate-line">Heart rate unavailable</div>}>
          <HeartRateMonitor pulsoidToken={(settings.pulsoidToken || API_KEYS.PULSOID)!} />
        </ErrorBoundary>
      )}
      {settings.bitrateAnchor === 'time' && bitrateJSX}
    </>
  );

  // Shared rendering logic for location and weather
  const renderLocationWeatherContent = () => (
    <>
      {/* Location section */}
      {locationDisplay && (
        <>
          {locationDisplay.primary && (
            <div className="location location-line">
              <div className="location-main">{locationDisplay.primary}</div>
            </div>
          )}
          {locationDisplay.secondary && settings.locationDisplay !== 'city' && (settings.locationDisplay !== 'custom' || settings.showCountryName) && (
            <div className={`location location-line location-sub-line ${!locationDisplay.primary ? 'country-only' : ''}`}>
              <div className="location-sub">
                {locationDisplay.secondary}
                {locationDisplay.countryCode && <LocationFlag countryCode={locationDisplay.countryCode} />}
              </div>
            </div>
          )}
        </>
      )}

      {/* Weather section */}
      {weatherDisplay && settings.showWeather && (
        <div
          className="weather weather-line weather-main-line"
          style={{ '--weather-scale': settings.weatherScale ?? 1.0 } as React.CSSProperties}
        >
          <div className="weather-text-group">
            <div className="weather-temperature">
              <span style={{ color: weatherDisplay.tempColor }}>{weatherDisplay.temperature}</span>
            </div>
            {(weatherDisplay.icon || weatherDisplay.description) && (
              <div className="weather-condition-group">
                {weatherDisplay.description && <span className="weather-description-text">{weatherDisplay.description}</span>}
                {weatherDisplay.icon && <span className="weather-icon-inline">{weatherDisplay.icon}</span>}
              </div>
            )}
            {weatherDisplay.warnings.length > 0 && (
              <div className="weather-warnings-list">
                {weatherDisplay.warnings.map((w) => (
                  <div
                    key={w.id}
                    className={`weather-warning-pill severity-${w.severity}`}
                    style={{
                      '--warning-accent': w.color,
                      '--warning-bg': w.bgColor,
                      '--warning-border': w.borderColor,
                    } as React.CSSProperties}
                  >
                    <span className="weather-warning-icon" aria-hidden="true">{w.icon}</span>
                    <span className="weather-warning-label">{w.label}</span>
                    {w.detail && <span className="weather-warning-detail">{w.detail}</span>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Movement Data section */}
      {(altitudeDisplay || speedDisplay || (settings.bitrateAnchor !== 'time' && isBitrateVisible)) && (
        <div className="movement-data-group">
          {altitudeDisplay && (
            <div className="weather weather-line movement-data-line">
              <div className="weather-temperature">{altitudeDisplay.formatted}</div>
            </div>
          )}
          {speedDisplay && (
            <div className="weather weather-line movement-data-line">
              <div className="weather-temperature">{speedDisplay.formatted}</div>
            </div>
          )}
          {settings.bitrateAnchor !== 'time' && bitrateJSX}
        </div>
      )}
    </>
  );

  const distanceDisplayData = useMemo(() => {
    const startCoords =
      sessionStartCoordsRef.current ||
      (currentGpsCoords ? ([currentGpsCoords[0], currentGpsCoords[1]] as [number, number]) : null);
    return calculateDistanceProgress({
      settings,
      currentGpsCoords,
      sessionStartCoords: startCoords,
      totalDistanceTracked,
    });
  }, [settings, currentGpsCoords, totalDistanceTracked]);

  useEffect(() => {
    distanceProgressRef.current = {
      ...distanceDisplayData,
      mode: settings.distanceMode === 'destination' ? 'destination' : 'manual',
      destinationName: settings.destinationName || '',
    };
  }, [distanceDisplayData, settings.distanceMode, settings.destinationName]);

  const showTimeWeatherLocation = settings.showTimeWeatherLocation !== false;
  const hasVisibleWeather = Boolean(settings.showWeather && weatherDisplay);
  const showLocationWeather = showTimeWeatherLocation && (!!locationDisplay || hasVisibleWeather || !!altitudeDisplay || !!speedDisplay || (settings.bitrateAnchor !== 'time' && isBitrateVisible));
  const isTimeVisible = (settings.showTime ?? true) && isValidTimezone(timezone) && !!timeDisplay.time;
  const isDateVisible = (settings.showDate ?? true) && isValidTimezone(timezone) && !!timeDisplay.date;
  const showTimeDate = showTimeWeatherLocation && (isTimeVisible || isDateVisible || Boolean(settings.pulsoidToken || API_KEYS.PULSOID) || (settings.bitrateAnchor === 'time' && !!bitrateJSX));

  return (
    <ErrorBoundary autoReload={false}>
      <div
        className="overlay-container obs-render"
        data-font={settings.globalFont || 'default'}
        data-theme={settings.globalTheme || 'default'}
        style={{
          ...mobileCanvasStyle,
          opacity: (overlayVisible && !isHidingForPic) ? 1 : 0,
          transition: (overlayVisible && !isHidingForPic)
            ? `opacity ${isPreviewMode ? '0.25s' : '0.8s'} ease-in-out`
            : 'none',
          visibility: isHidingForPic ? 'hidden' : 'visible'
        }}
      >
        <div className="top-left">
          {settings.swapLocationTimePositions ? (
            /* Swapped: Show Location/Weather on Left */
            (showLocationWeather || (settings.combineDateTimeWithLocation && showTimeDate)) ? (
              <div
                className={`overlay-box align-left ${!settings.showBackground ? 'no-background' : ''}`}
                style={{
                  alignItems: 'flex-start',
                  transform: `scale(${settings.timeWeatherLocationScale ?? 1.0})`,
                  transformOrigin: 'top left'
                }}
              >
                {settings.combineDateTimeWithLocation && renderTimeDateContent(false)}
                {showLocationWeather && renderLocationWeatherContent()}
              </div>
            ) : null
          ) : (
            /* Normal: Show Time/Date on Left */
            (!settings.combineDateTimeWithLocation && showTimeDate) ? (
              <div
                className={`overlay-box ${!settings.showBackground ? 'no-background' : ''}`}
                style={{
                  transform: `scale(${settings.timeWeatherLocationScale ?? 1.0})`,
                  transformOrigin: 'top left'
                }}
              >
                {renderTimeDateContent(false)}
              </div>
            ) : null
          )}

          {/* To-Do List - Top Left (below time) */}
          {renderTodoListBox('left')}
          {settings.todoListPosition === 'left' && donationGoalsJSX}
          {settings.todoListPosition === 'left' && !donationGoalsJSX && settings.showDonationGoals && donationToast && (
            <div
              className={`overlay-box donation-goals-box ${(!settings.showBackground || settings.donoShowBackground === false) ? 'no-background' : ''}`}
              style={{
                marginTop: '12px',
                display: 'flex',
                flexDirection: 'column',
                minWidth: '220px',
                maxWidth: '320px',
                alignSelf: 'flex-start',
                transform: `translate(${settings.donationGoalsX || 0}px, ${settings.donationGoalsY || 0}px) scale(${settings.donationGoalsScale || 1})`,
                transformOrigin: 'top left',
                pointerEvents: 'none',
                padding: '12px 16px',
                filter: 'drop-shadow(0 4px 8px rgba(0, 0, 0, 0.4))',
              }}
            >
              <div className={`dono-toast ${donationToast.phase}`}>
                <span className="dono-toast-icon">{donationToast.icon}</span>
                <div className="dono-toast-body">
                  <span className="dono-toast-name">{donationToast.username} {donationToast.label}</span>
                  <span className="dono-toast-amount">{donationToast.amount}</span>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="top-right">
          {settings.swapLocationTimePositions ? (
            /* Swapped: Show Time/Date on Right */
            (!settings.combineDateTimeWithLocation && showTimeDate) ? (
              <div
                className={`overlay-box ${!settings.showBackground ? 'no-background' : ''}`}
                style={{
                  alignItems: 'flex-end',
                  transform: `scale(${settings.timeWeatherLocationScale ?? 1.0})`,
                  transformOrigin: 'top right'
                }}
              >
                {renderTimeDateContent(true)}
              </div>
            ) : null
          ) : (
            /* Normal: Show Location/Weather on Right */
            (showLocationWeather || (settings.combineDateTimeWithLocation && showTimeDate)) ? (
              <div
                className={`overlay-box ${!settings.showBackground ? 'no-background' : ''}`}
                style={{
                  alignItems: 'flex-end',
                  alignSelf: 'flex-end',
                  transform: `scale(${settings.timeWeatherLocationScale ?? 1.0})`,
                  transformOrigin: 'top right'
                }}
              >
                {settings.combineDateTimeWithLocation && renderTimeDateContent(true)}
                {showLocationWeather && renderLocationWeatherContent()}
              </div>
            ) : null
          )}

          {/* To-Do List - Top Right (below location) */}
          {renderTodoListBox('right')}
          {settings.todoListPosition === 'right' && donationGoalsJSX}
          {settings.todoListPosition === 'right' && !donationGoalsJSX && settings.showDonationGoals && donationToast && (
            <div
              className={`overlay-box donation-goals-box ${(!settings.showBackground || settings.donoShowBackground === false) ? 'no-background' : ''}`}
              style={{
                marginTop: '12px',
                display: 'flex',
                flexDirection: 'column',
                minWidth: '220px',
                maxWidth: '320px',
                alignSelf: 'flex-end',
                transform: `translate(${settings.donationGoalsX || 0}px, ${settings.donationGoalsY || 0}px) scale(${settings.donationGoalsScale || 1})`,
                transformOrigin: 'top right',
                pointerEvents: 'none',
                padding: '12px 16px',
                filter: 'drop-shadow(0 4px 8px rgba(0, 0, 0, 0.4))',
              }}
            >
              <div className={`dono-toast ${donationToast.phase}`}>
                <span className="dono-toast-icon">{donationToast.icon}</span>
                <div className="dono-toast-body">
                  <span className="dono-toast-name">{donationToast.username} {donationToast.label}</span>
                  <span className="dono-toast-amount">{donationToast.amount}</span>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Social Media Rotation Panel */}
        {settings.showSocials !== false && activeSocials.length > 0 && (
          <div className={settings.socialPosition === 'bottom-middle' ? 'bottom-middle' : 'top-middle'} style={{ transform: `translate(${settings.socialX || 0}px, ${-(settings.socialY || 0)}px) scale(${settings.socialScale || 1})`, transformOrigin: settings.socialPosition === 'bottom-middle' ? 'bottom center' : 'top center', opacity: socialVisible ? 1 : 0, transition: 'opacity 1.5s ease-in-out', pointerEvents: socialVisible ? 'auto' : 'none' }}>
            <div className={`overlay-box social-box ${!(settings.socialShowBackground ?? true) ? 'no-background' : ''}`} style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 16px', minWidth: '150px' }}>
              <div className="social-item kick-style-text" data-theme={settings.socialTextTheme || 'default'} style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <div className="social-icons-group" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  {activeSocials.includes('kick') && (
                    <span className="social-icon social-icon-kick" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#53FC19', color: '#000000', borderRadius: '8px', width: '32px', height: '32px', boxShadow: '0 3px 8px rgba(0,0,0,0.5)', transition: 'transform 0.2s ease' }}>
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M1.333 0h8v5.333H12V2.667h2.667V0h8v8H20v2.667h-2.667v2.666H20V16h2.667v8h-8v-2.667H12v-2.666H9.333V24h-8Z"/></svg>
                    </span>
                  )}
                  {activeSocials.includes('twitch') && (
                    <span className="social-icon social-icon-twitch" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#9146FF', color: '#FFFFFF', borderRadius: '8px', width: '32px', height: '32px', boxShadow: '0 3px 8px rgba(0,0,0,0.5)', transition: 'transform 0.2s ease' }}>
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z"/></svg>
                    </span>
                  )}
                  {activeSocials.includes('x') && (
                    <span className="social-icon social-icon-x" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#000000', color: '#FFFFFF', border: '1px solid rgba(255,255,255,0.25)', borderRadius: '8px', width: '32px', height: '32px', boxShadow: '0 3px 8px rgba(0,0,0,0.5)', transition: 'transform 0.2s ease' }}>
                      <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
                    </span>
                  )}
                  {activeSocials.includes('youtube') && (
                    <span className="social-icon social-icon-youtube" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#FF0000', color: '#FFFFFF', borderRadius: '8px', width: '32px', height: '32px', boxShadow: '0 3px 8px rgba(0,0,0,0.5)', transition: 'transform 0.2s ease' }}>
                      <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>
                    </span>
                  )}
                  {activeSocials.includes('instagram') && (
                    <span className="social-icon social-icon-instagram" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'linear-gradient(45deg, #f09433 0%, #e6683c 25%, #dc2743 50%, #cc2366 75%, #bc1888 100%)', color: '#FFFFFF', borderRadius: '8px', width: '32px', height: '32px', boxShadow: '0 3px 8px rgba(0,0,0,0.5)', transition: 'transform 0.2s ease' }}>
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/></svg>
                    </span>
                  )}
                  {activeSocials.includes('tiktok') && (
                    <span className="social-icon social-icon-tiktok" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#000000', color: '#25F4EE', border: '1px solid rgba(37, 244, 238, 0.4)', borderRadius: '8px', width: '32px', height: '32px', boxShadow: '0 3px 8px rgba(0,0,0,0.5)', transition: 'transform 0.2s ease' }}>
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"/></svg>
                    </span>
                  )}
                </div>
                <span className="social-name" style={{ fontFamily: settings.socialFontFamily || 'Impact', fontSize: '1.4em', lineHeight: 1 }}>{settings.socialName}</span>
              </div>
            </div>
          </div>
        )}

        {/* Bottom Left Panel (URLs) */}
        {(() => {
          const activeTextUrls = (settings.urls || []).filter(
            (u) => u.active && (!u.type || u.type === 'text') && isSafeCustomUrl(u.url || '')
          );
          const stackedTextUrls = activeTextUrls.filter(
            (u) => (u.x || 0) === 0 && (u.y || 0) === 0 && (u.scale ?? 1) === 1
          );
          const positionedTextUrls = activeTextUrls.filter(
            (u) => (u.x || 0) !== 0 || (u.y || 0) !== 0 || (u.scale ?? 1) !== 1
          );

          return (
            <>
              {stackedTextUrls.length > 0 && (
                <div className="bottom-left">
                  <div className={`overlay-box ${!settings.showBackground ? 'no-background' : ''}`}>
                    {stackedTextUrls.map((url) => (
                      <div key={url.id} className="url-item">
                        <div className="url-label">{url.label}</div>
                        <div className="url-address">{url.url}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {positionedTextUrls.map((url) => (
                <div
                  key={url.id}
                  className={`overlay-box ${!settings.showBackground ? 'no-background' : ''}`}
                  style={{
                    position: 'absolute',
                    left: `${10 + (url.x || 0)}px`,
                    bottom: `${10 - (url.y || 0)}px`,
                    transform: `scale(${url.scale ?? 1})`,
                    transformOrigin: 'bottom left',
                    zIndex: 998,
                    maxWidth: '460px',
                    pointerEvents: 'none',
                  }}
                >
                  <div className="url-item">
                    <div className="url-label">{url.label}</div>
                    <div className="url-address">{url.url}</div>
                  </div>
                </div>
              ))}
            </>
          );
        })()}

        {/* Embedded Browser Sources (Full Screen / Absolute) */}
        {
          settings.urls && settings.urls.filter(u => u.active && u.type === 'embed').map(url => (
            <EmbedUrl key={url.id} url={url} />
          ))
        }


        {/* Low Bitrate Alert Text (Slide up) */}
        {
          settings.lowBitrateAlertFont !== 'disabled' && (() => {
            const defaultAlertText = settings.lowBitrateAlertFont === 'basic'
              ? 'Connection has low bitrate, please hold on...'
              : 'LOW BITRATE - PLEASE WAIT!';
            const customLowText = (settings.lowBitrateAlertText || '').trim();
            const customCriticalText = (settings.criticalBitrateAlertText || '').trim();
            const alertMessage = bitrateDisplay?.warningLevel === 'red' && customCriticalText
              ? customCriticalText
              : (customLowText || defaultAlertText);

            return (
              <div
                className={`low-bitrate-alert-container ${bitrateDisplay && bitrateDisplay.warningLevel !== 'none' ? `active alert-${bitrateDisplay.warningLevel}` : ''}`}
                style={{
                  transform: `translateX(calc(-50% + ${settings.lowBitrateAlertX || 0}px)) scale(${settings.lowBitrateAlertScale || 1})`,
                  left: '50%',
                  bottom: bitrateDisplay && bitrateDisplay.warningLevel !== 'none' ? `${40 + (settings.lowBitrateAlertY || 0)}px` : `${-300 + (settings.lowBitrateAlertY || 0)}px`
                }}
              >
                <div className={`low-bitrate-alert-text-box font-theme-${settings.lowBitrateAlertFont || 'default'}`}>
                  {settings.lowBitrateAlertFont !== 'basic' && <span className="low-bitrate-warning-icon">⚠️</span>}
                  <span className="low-bitrate-warning-text">
                    {alertMessage}
                  </span>
                </div>
              </div>
            );
          })()
        }
        {/* Calorie Tracker */}
        {/* Twitch Sub Goals */}
        {settings.showSubGoals && (settings.showTotalSubGoal !== false || settings.showDailySubGoal !== false) && (() => {
          const hideBg = !settings.showBackground || (settings.subGoalsShowBackground ?? true) === false || settings.subGoalsStyle === 'no-background';
          const hideBars = settings.subGoalsStyle === 'text-only' || settings.subGoalsStyle === 'no-bars';

          const totalGoal = settings.totalSubGoal || 100;
          const totalCurrent = settings.totalSubCurrent || 0;
          const totalPct = totalGoal > 0 ? Math.min(100, (totalCurrent / totalGoal) * 100) : 0;
          const totalDone = totalPct >= 100;

          const dailyGoal = settings.dailySubGoal || 10;
          const dailyCurrent = settings.dailySubLastReset === new Date().toLocaleDateString('en-CA') ? (settings.dailySubCurrent || 0) : 0;
          const dailyPct = dailyGoal > 0 ? Math.min(100, (dailyCurrent / dailyGoal) * 100) : 0;
          const dailyDone = dailyPct >= 100;

          const getFontFamily = (fontTheme?: string) => {
            switch (fontTheme) {
              case 'neon': return '"Comic Sans MS", cursive, sans-serif';
              case 'retro': return '"Courier New", Courier, monospace';
              case 'impact': return 'Impact, sans-serif';
              default: return 'inherit';
            }
          };
          const fontFam = getFontFamily(settings.subGoalsFont);
          const fontWght = settings.subGoalsFont === 'bold' ? 900 : 800;
          const showShadow = settings.subGoalsShowStroke ?? true;
          
          // Use a dense 1px 8-directional text-shadow for a crisp outline on small font sizes without jagged edges
          const shadowStyle = showShadow ? '1px 1px 0 #000, -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 0 1px 0 #000, 0 -1px 0 #000, 1px 0 0 #000, -1px 0 0 #000, 0px 4px 8px rgba(0,0,0,0.9)' : 'none';

          return (
            <div
              className={`overlay-box donation-goals-box theme-${settings.globalTheme || 'default'} ${hideBg ? 'no-background' : ''}`}
              style={{
                position: 'absolute',
                top: '20px',
                left: '20px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                minWidth: '220px',
                maxWidth: '320px',
                transform: `translate(${settings.subGoalsX || 0}px, ${settings.subGoalsY || 0}px) scale(${settings.subGoalsScale || 1})`,
                transformOrigin: 'top left',
                zIndex: 50,
                padding: '12px 16px',
                pointerEvents: 'none',
              }}
            >
              {/* Total Subs */}
              {settings.showTotalSubGoal !== false && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
                  <div style={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'center', gap: 6, width: '100%' }}>
                    <span style={{ color: '#fff', fontFamily: fontFam, fontWeight: fontWght, fontSize: '0.9em', textShadow: shadowStyle, textTransform: 'uppercase', whiteSpace: 'nowrap' }}>
                      TOTAL SUBS
                    </span>
                    <span style={{ color: totalDone ? '#fbbf24' : '#ffffff', fontFamily: fontFam, fontWeight: fontWght, fontSize: '0.85em', textShadow: shadowStyle }}>
                      {totalCurrent} / {totalGoal}
                    </span>
                  </div>
                  {!hideBars && (
                    <div style={{ 
                      height: 8, 
                      borderRadius: 4, 
                      background: hideBg ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.15)', 
                      boxShadow: hideBg ? '0 0 4px rgba(0,0,0,0.8), inset 0 0 2px rgba(0,0,0,0.8)' : 'none',
                      overflow: 'hidden', 
                      width: '100%' 
                    }}>
                      <div style={{
                        height: '100%',
                        width: `${totalPct}%`,
                        background: totalDone ? 'linear-gradient(90deg, #fbbf24, #f59e0b)' : 'linear-gradient(90deg, #f59e0b, #ef4444)',
                        borderRadius: 4,
                        transition: 'width 0.6s cubic-bezier(0.34,1.56,0.64,1)',
                      }} />
                    </div>
                  )}
                </div>
              )}

              {/* Daily Subs */}
              {settings.showDailySubGoal !== false && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}>
                  <div style={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'center', gap: 6, width: '100%' }}>
                    <span style={{ color: '#fff', fontFamily: fontFam, fontWeight: fontWght, fontSize: '0.9em', textShadow: shadowStyle, textTransform: 'uppercase', whiteSpace: 'nowrap' }}>
                      DAILY SUBS
                    </span>
                    <span style={{ color: dailyDone ? '#fbbf24' : '#ffffff', fontFamily: fontFam, fontWeight: fontWght, fontSize: '0.85em', textShadow: shadowStyle }}>
                      {dailyCurrent} / {dailyGoal}
                    </span>
                  </div>
                  {!hideBars && (
                    <div style={{ 
                      height: 8, 
                      borderRadius: 4, 
                      background: hideBg ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.15)', 
                      boxShadow: hideBg ? '0 0 4px rgba(0,0,0,0.8), inset 0 0 2px rgba(0,0,0,0.8)' : 'none',
                      overflow: 'hidden', 
                      width: '100%' 
                    }}>
                      <div style={{
                        height: '100%',
                        width: `${dailyPct}%`,
                        background: dailyDone ? 'linear-gradient(90deg, #fbbf24, #f59e0b)' : 'linear-gradient(90deg, #f59e0b, #ef4444)',
                        borderRadius: 4,
                        transition: 'width 0.6s cubic-bezier(0.34,1.56,0.64,1)',
                      }} />
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

        <CalorieTracker
          calories={(totalDistanceTracked / 1000) * CALORIES_PER_KM}
          goal={settings.calorieGoal || 500}
          visible={settings.showCalorieTracker || false}
          scale={settings.calorieTrackerScale || 1}
          x={settings.calorieTrackerX || 0}
          y={settings.calorieTrackerY || 0}
        />

        {(() => {
          const { current: computedCurrent, goal: computedGoal, unit } = distanceDisplayData;

          const destNameFormatted = settings.destinationName
            ? (settings.destinationName.toUpperCase().startsWith('TO:')
                ? settings.destinationName.toUpperCase()
                : `TO: ${settings.destinationName.toUpperCase()}`)
            : '';

          const liveLocFormatted = (settings.distanceShowCurrentLocation ?? true) && location?.primary
            ? (location.primary.toUpperCase().startsWith('IN:')
                ? location.primary.toUpperCase()
                : `IN: ${location.primary.toUpperCase()}`)
            : '';

          return (
            <DistanceTracker
              current={computedCurrent}
              goal={computedGoal}
              unit={unit}
              title={settings.distanceTitle || ''}
              locationText={destNameFormatted}
              currentLocationText={liveLocFormatted}
              icon={settings.distanceIcon || '🛼'}
              visible={settings.showDistanceTracker || false}
              color={settings.distanceColor || 'neon-green'}
              styleVariant={settings.distanceStyle || 'default'}
              fontStyle={settings.distanceFont || 'default'}
              scale={settings.distanceScale || 1.0}
              x={settings.distanceX || 0}
              y={settings.distanceY || 0}
              showRemaining={settings.distanceShowRemaining ?? true}
              isDestinationMode={settings.distanceMode === 'destination'}
            />
          );
        })()}

        <CountdownTimer
          visible={Boolean(settings.showCountdown)}
          title={settings.countdownTitle ?? 'SUBATHON'}
          isRunning={Boolean(settings.countdownIsRunning)}
          endTimestamp={settings.countdownEndTimestamp ?? null}
          pausedRemainingMs={settings.countdownPausedRemainingMs}
          startSeconds={settings.countdownStartSeconds ?? 3600}
          design={settings.countdownDesign || 'glass'}
          color={settings.countdownColor || 'cyan'}
          position={settings.countdownPosition || 'top-center'}
          showBackground={settings.countdownShowBackground ?? true}
          scale={settings.countdownScale || 1.0}
          x={settings.countdownX || 0}
          y={settings.countdownY || 0}
          lastAddEvent={settings.countdownLastAddEvent ?? null}
        />


        {/* Standalone Minimap Container */}
        {
          mapCoords && (
            <div
              className={`minimap standalone-minimap ${settings.minimapPosition === 'right' ? 'anchor-right' : 'anchor-left'} ${minimapVisible ? 'map-active' : 'map-inactive'}`}
              style={{
                opacity: minimapOpacity,
                position: 'absolute',
                bottom: '20px',
                [settings.minimapPosition === 'right' ? 'right' : 'left']: '20px',
                width: `${200 * ((settings.minimapScale || 100) / 100)}px`,
                height: `${200 * ((settings.minimapScale || 100) / 100)}px`,
                transform: `translate(${settings.minimapX || 0}px, ${-Math.max(-600, Math.min(600, settings.minimapY || 0))}px) 
                            ${!minimapVisible ? 'scale(0.7) translateY(40px) rotate(8deg)' : 'scale(1) translateY(0) rotate(0deg)'}`,
                transition: 'all 0.8s cubic-bezier(0.34, 1.56, 0.64, 1)',
                zIndex: 100,
                pointerEvents: 'none',
                filter: minimapVisible ? `blur(0px) ${settings.showBackground ? 'drop-shadow(0 10px 15px rgba(0,0,0,0.3))' : ''}` : 'blur(8px)',
                borderRadius: settings.minimapShape === 'square' ? '16px' : '50%',
                overflow: 'hidden',
                boxShadow: (minimapVisible && settings.showBackground) ? '0 10px 30px rgba(0, 0, 0, 0.4)' : 'none'
              }}
            >
              <ErrorBoundary fallback={<div className="minimap-placeholder" style={{ width: '100%', height: '100%' }}>Map unavailable</div>}>
                <MapLibreMinimap
                  lat={mapCoords[0]}
                  lon={mapCoords[1]}
                  isVisible={minimapVisible}
                  zoomLevel={settings.mapZoomLevel}
                  customZoom={settings.customMapZoom}
                  timezone={timezone || undefined}
                  isNight={isNightTime}
                  mapStyle={settings.mapStyle}
                  shape={settings.minimapShape || 'circle'}
                />
              </ErrorBoundary>
            </div>
          )
        }
        {/* OBS AUTO-SWITCHER DEBUG PANEL */}
        {settings.obsAutoSwitchDebugger && settings.obsAutoSwitchSceneToggle && (() => {
          const staleThresholdMs = settings.obsAutoSwitchSceneToggle ? 3500 : 10000;
    const isStale = bitrateUpdateTimestamp > 0 && (Date.now() - bitrateUpdateTimestamp) > staleThresholdMs;
          const isOffline = currentBitrate === null || currentBitrate <= 0 || isStale;
          const hasFetched = bitrateUpdateTimestamp > 0 || consecutiveBitrateFailuresRef.current > 0;
          return (
            <div style={{
              position: 'absolute',
              top: '20px',
              left: '20px',
              background: 'rgba(0,0,0,0.9)',
              color: '#0f0',
              padding: '15px',
              borderRadius: '8px',
              border: '1px solid #0f0',
              zIndex: 999999,
              fontFamily: 'monospace',
              fontSize: '13px',
              lineHeight: '1.6',
              boxShadow: '0 0 10px rgba(0,255,0,0.3)',
              maxWidth: '460px',
              pointerEvents: 'auto'
            }}>
              <h3 style={{ margin: '0 0 8px 0', borderBottom: '1px solid #0f0', paddingBottom: '5px', color: '#fff', fontSize: '14px' }}>📡 OBS Auto-Switch Debugger</h3>
              <div><strong style={{color:'#fff'}}>Ready:</strong> {(settings.obsAutoSwitchSceneToggle && settings.obsWebsocketUrl) ? '✅ YES' : '❌ NO'}</div>
              <div><strong style={{color:'#fff'}}>Ingest:</strong> <span style={{color:'#38bdf8'}}>{activeIngestProtocol ? formatIngestLabel(activeIngestProtocol) : (settings.bitrateSourceMode || 'auto').toUpperCase()}</span></div>
              <div><strong style={{color:'#fff'}}>Bitrate:</strong> <span style={{color: currentBitrate && currentBitrate > 0 ? '#0f0' : '#f44'}}>{currentBitrate === null ? 'null' : `${currentBitrate} kbps`}{currentRtt !== null ? ` / ${currentRtt}ms` : ''}</span></div>
              <div><strong style={{color:'#fff'}}>Is Offline:</strong> <span style={{color: isOffline ? '#f44' : '#0f0'}}>{String(isOffline)}</span></div>
              <div><strong style={{color:'#fff'}}>Has Fetched:</strong> {String(hasFetched)}</div>
              <div><strong style={{color:'#fff'}}>Failures:</strong> {consecutiveBitrateFailuresRef.current}</div>
              <div><strong style={{color:'#fff'}}>Last State:</strong> <span style={{color:'#ff0'}}>{lastBitrateStateRef.current || 'null'}</span></div>
              <div><strong style={{color:'#fff'}}>Offline Scene:</strong> {settings.obsOfflineSceneName || 'NOT SET'}</div>
              <div><strong style={{color:'#fff'}}>Live Scene:</strong> {settings.obsLiveSceneName || 'NOT SET'}</div>
              <div style={{borderTop:'1px solid #0f0', marginTop:'8px', paddingTop:'8px', color:'#ff0', fontSize:'12px', wordBreak:'break-all'}}>
                <strong>Log:</strong> {lastSwitchLog}
              </div>
              <button
                onClick={async () => {
                  const scene = isOffline ? settings.obsOfflineSceneName : settings.obsLiveSceneName;
                  if (!scene) { setLastSwitchLog('❌ No scene name set!'); return; }
                  setLastSwitchLog(`Manually calling for: ${scene}...`);
                  try {
                    const res = await fetch('/api/obs-switch-scene', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ sceneName: scene, obsUrl: settings.obsWebsocketUrl, obsPassword: settings.obsWebsocketPassword }) });
                    const d = await res.json();
                    setLastSwitchLog(d.success ? `✅ Manual switch OK: ${scene}` : `❌ ${d.error}`);
                  } catch(e) { setLastSwitchLog(`❌ Error: ${String(e)}`); }
                }}
                style={{ marginTop:'10px', padding:'6px 12px', background:'#0f0', color:'#000', border:'none', borderRadius:'4px', cursor:'pointer', fontWeight:'bold', width:'100%' }}
              >
                🔧 Force Switch to {isOffline ? `Offline (${settings.obsOfflineSceneName || '?'})` : `Live (${settings.obsLiveSceneName || '?'})`} Now
              </button>
            </div>
          );
        })()}

        {/* Twitch Collab Shoutout Card Overlay */}
        {!isHidingForPic && settings.shoutout && settings.shoutout.active && (!settings.shoutout.triggeredAt || (Date.now() - settings.shoutout.triggeredAt) < ((settings.shoutout.durationSeconds || 15) * 1000)) && (
          <div
            style={{
              position: 'fixed',
              bottom: '60px',
              left: '50%',
              transform: `translate(calc(-50% + ${settings.shoutoutX || 0}px), ${-(settings.shoutoutY || 0)}px) scale(${settings.shoutoutScale || 1})`,
              transformOrigin: 'center bottom',
              zIndex: 9999,
              pointerEvents: 'none'
            }}
          >
            <div className={`shoutout-overlay-card ${shoutoutExiting ? 'exiting' : ''}`}>
              <div className="shoutout-avatar-wrapper">
                <img
                  src={settings.shoutout.avatarUrl || `https://unavatar.io/twitch/${settings.shoutout.username}`}
                  alt={settings.shoutout.displayName}
                  className="shoutout-avatar-img"
                  onError={(e) => {
                    const target = e.target as HTMLImageElement;
                    if (!target.dataset.triedUnavatar) {
                      target.dataset.triedUnavatar = 'true';
                      target.src = `https://unavatar.io/twitch/${settings.shoutout?.username}`;
                    } else if (!target.dataset.triedStatic) {
                      target.dataset.triedStatic = 'true';
                      target.src = `https://api.ivr.fi/v2/twitch/avatar/${settings.shoutout?.username}`;
                    }
                  }}
                />
                <span className="shoutout-live-badge">LIVE</span>
              </div>
              <div className="shoutout-content-body">
                <div className="shoutout-top-row">
                  <span className="shoutout-tag-badge">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                      <path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z"/>
                    </svg>
                    TWITCH COLLAB
                  </span>
                  {settings.shoutout.gameName && (
                    <span className="shoutout-game-badge">🎮 {settings.shoutout.gameName}</span>
                  )}
                </div>
                <div className="shoutout-username">@{settings.shoutout.displayName}</div>
                <div className="shoutout-message">{settings.shoutout.customText || 'Collab Streamer'} &bull; twitch.tv/{settings.shoutout.username}</div>
              </div>
            </div>
          </div>
        )}

        {/* Stream Snapshot (!pic) Overlay Toast */}
        {picSnapshotToast && (
          <div
            style={{
              position: 'fixed',
              top: '80px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 99999,
              pointerEvents: 'none'
            }}
          >
            <div className={`pic-toast-card ${picSnapshotToast.phase === 'exiting' ? 'exiting' : ''}`}>
              <div className="pic-toast-icon-wrap">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#53FC19" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                  <circle cx="12" cy="13" r="4"/>
                </svg>
              </div>
              <div className="pic-toast-body">
                <div className="pic-toast-title">📸 STREAM SNAPSHOT TAKEN!</div>
                <div className="pic-toast-desc">
                  {picSnapshotToast.points > 0 ? (
                    <>
                      <span className="pic-toast-user">@{picSnapshotToast.user}</span> spent <span className="pic-toast-pts">{picSnapshotToast.points} pts</span> • Sent to Discord!
                    </>
                  ) : (
                    <>
                      <span className="pic-toast-user">@{picSnapshotToast.user}</span> snapped the stream • Sent to Discord!
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Stream Clip (!clip) Overlay Toast */}
        {clipToast && (
          <div
            style={{
              position: 'fixed',
              top: '80px',
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 99999,
              pointerEvents: 'none'
            }}
          >
            <div className={`clip-toast-card ${clipToast.phase === 'exiting' ? 'exiting' : ''}`}>
              <div className="clip-toast-icon-wrap">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#00d2ff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/>
                  <line x1="7" y1="2" x2="7" y2="22"/>
                  <line x1="17" y1="2" x2="17" y2="22"/>
                  <line x1="2" y1="12" x2="22" y2="12"/>
                  <line x1="2" y1="7" x2="7" y2="7"/>
                  <line x1="2" y1="17" x2="7" y2="17"/>
                  <line x1="17" y1="17" x2="22" y2="17"/>
                  <line x1="17" y1="7" x2="22" y2="7"/>
                </svg>
              </div>
              <div className="clip-toast-body">
                <div className="clip-toast-title">
                  🎬 {clipToast.title ? `"${clipToast.title}" (${clipToast.duration}s)` : `STREAM CLIP CREATED (${clipToast.duration}s)!`}
                </div>
                <div className="clip-toast-desc">
                  {clipToast.points > 0 ? (
                    <>
                      <span className="pic-toast-user">@{clipToast.user}</span> spent <span className="clip-toast-pts">{clipToast.points} pts</span> • Sent to Discord!
                    </>
                  ) : (
                    <>
                      <span className="clip-toast-user">@{clipToast.user}</span> clipped the stream • Sent to Discord!
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div >
    </ErrorBoundary >
  );
}

// Export wrapped version that doesn't auto-reload on errors
function OverlayPageWrapper() {
  return (
    <ErrorBoundary
      autoReload={false} // Disable auto-reload - keep elements visible indefinitely
    >
      <OverlayPage />
    </ErrorBoundary>
  );
}

export default OverlayPageWrapper;

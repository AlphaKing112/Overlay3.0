import type { CountdownAddEvent, OverlaySettings } from '@/types/settings';

export type CountdownAction =
  | { type: 'start' }
  | { type: 'pause' }
  | { type: 'reset'; startSeconds?: number }
  | {
      type: 'add';
      seconds: number;
      source: 'manual' | 'sub' | 'donation' | 'cheer';
      username?: string;
      label?: string;
      eventId?: string;
    };

export interface CountdownRuntimePatch {
  countdownStartSeconds?: number;
  countdownIsRunning: boolean;
  countdownEndTimestamp: number | null;
  countdownPausedRemainingMs: number;
  countdownLastAddEvent: CountdownAddEvent | null;
  countdownStateUpdatedAt: number;
}

/** Formats non-negative whole seconds as HH:MM:SS (supports >= 100h cleanly). */
export function formatSecondsClock(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safeSec / 3600);
  const minutes = Math.floor((safeSec % 3600) / 60);
  const seconds = safeSec % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Formats a +/- seconds delta concisely for badges (e.g. +30s, +2m, +1m 30s, +1h 05m). */
export function formatAddedTimeText(seconds: number): string {
  const sign = seconds < 0 ? '-' : '+';
  const abs = Math.round(Math.abs(seconds));
  if (abs === 0) return '+0s';
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  if (h > 0) {
    if (m > 0 && s > 0) return `${sign}${h}h ${m}m ${s}s`;
    if (m > 0) return `${sign}${h}h ${m}m`;
    if (s > 0) return `${sign}${h}h ${s}s`;
    return `${sign}${h}h`;
  }
  if (m > 0) {
    return s > 0 ? `${sign}${m}m ${s}s` : `${sign}${m}m`;
  }
  return `${sign}${s}s`;
}

/** Returns remaining countdown milliseconds at the given instant. */
export function getRemainingCountdownMs(settings: Partial<OverlaySettings>, now: number = Date.now()): number {
  if (settings.countdownIsRunning && typeof settings.countdownEndTimestamp === 'number' && settings.countdownEndTimestamp > 0) {
    return Math.max(0, settings.countdownEndTimestamp - now);
  }
  if (typeof settings.countdownPausedRemainingMs === 'number' && settings.countdownPausedRemainingMs >= 0) {
    return settings.countdownPausedRemainingMs;
  }
  return Math.max(0, (settings.countdownStartSeconds ?? 3600) * 1000);
}

/** Returns whole display seconds using ceiling while running so 01:00:00 stays exact for the first tick. */
export function getCountdownDisplaySeconds(settings: Partial<OverlaySettings>, now: number = Date.now()): number {
  const remMs = getRemainingCountdownMs(settings, now);
  if (remMs <= 0) return 0;
  return settings.countdownIsRunning ? Math.ceil(remMs / 1000) : Math.round(remMs / 1000);
}

/** Computes whole seconds to add for a tip/cheer amount based on settings. */
export function computeDonationAddedSeconds(settings: Partial<OverlaySettings>, amount: number): number {
  if (!settings.showCountdown || settings.countdownAddOnDonation === false) return 0;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return 0;

  const minAmount = typeof settings.countdownDonoMinAmount === 'number' ? Math.max(0, settings.countdownDonoMinAmount) : 1;
  if (amount < minAmount) return 0;

  const configuredSeconds = typeof settings.countdownDonoSeconds === 'number' ? Math.max(0, settings.countdownDonoSeconds) : 30;
  if (configuredSeconds <= 0) return 0;

  if (settings.countdownDonoRateMode === 'per_donation') {
    return Math.round(configuredSeconds);
  }
  return Math.max(0, Math.round(amount * configuredSeconds));
}

/** Atomically computes the next timer state from current settings and an action. */
export function applyCountdownAction(
  current: Partial<OverlaySettings>,
  action: CountdownAction,
  now: number = Date.now()
): CountdownRuntimePatch {
  const startSec = Math.max(0, Math.round(current.countdownStartSeconds ?? 3600));
  const currentRemMs = getRemainingCountdownMs(current, now);

  if (action.type === 'start') {
    const resumeMs = currentRemMs > 0 ? currentRemMs : Math.max(1000, startSec * 1000);
    return {
      countdownIsRunning: true,
      countdownEndTimestamp: now + resumeMs,
      countdownPausedRemainingMs: resumeMs,
      countdownLastAddEvent: current.countdownLastAddEvent ?? null,
      countdownStateUpdatedAt: now,
    };
  }

  if (action.type === 'pause') {
    return {
      countdownIsRunning: false,
      countdownEndTimestamp: null,
      countdownPausedRemainingMs: currentRemMs,
      countdownLastAddEvent: current.countdownLastAddEvent ?? null,
      countdownStateUpdatedAt: now,
    };
  }

  if (action.type === 'reset') {
    const nextStartSec =
      typeof action.startSeconds === 'number' && Number.isFinite(action.startSeconds)
        ? Math.max(0, Math.round(action.startSeconds))
        : startSec;
    const resetMs = nextStartSec * 1000;
    return {
      countdownStartSeconds: nextStartSec,
      countdownIsRunning: false,
      countdownEndTimestamp: null,
      countdownPausedRemainingMs: resetMs,
      countdownLastAddEvent: null,
      countdownStateUpdatedAt: now,
    };
  }

  // action.type === 'add'
  const deltaSec = Math.round(action.seconds || 0);
  const deltaMs = deltaSec * 1000;
  const isRunning = Boolean(current.countdownIsRunning);
  const nextRemainingMs = isRunning
    ? Math.max(0, Math.max(now, current.countdownEndTimestamp || now) - now + deltaMs)
    : Math.max(0, currentRemMs + deltaMs);

  const event: CountdownAddEvent = {
    id: action.eventId || `cd_${now}_${Math.random().toString(36).slice(2, 8)}`,
    seconds: deltaSec,
    source: action.source,
    ...(action.label ? { label: action.label.slice(0, 60) } : {}),
    ...(action.username ? { username: action.username.slice(0, 50) } : {}),
    timestamp: now,
  };

  return {
    countdownIsRunning: isRunning,
    countdownEndTimestamp: isRunning ? now + nextRemainingMs : null,
    countdownPausedRemainingMs: nextRemainingMs,
    countdownLastAddEvent: event,
    countdownStateUpdatedAt: now,
  };
}

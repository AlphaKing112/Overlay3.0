"use client";

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CountdownAddEvent,
  CountdownColor,
  CountdownDesign,
  CountdownPosition,
} from '@/types/settings';
import {
  formatAddedTimeText,
  formatSecondsClock,
  getCountdownDisplaySeconds,
} from '@/lib/countdown-helper';

export interface CountdownTimerProps {
  visible: boolean;
  title?: string;
  isRunning: boolean;
  endTimestamp?: number | null;
  pausedRemainingMs?: number;
  startSeconds?: number;
  design?: CountdownDesign;
  color?: CountdownColor;
  position?: CountdownPosition;
  showBackground?: boolean;
  scale?: number;
  x?: number;
  y?: number;
  lastAddEvent?: CountdownAddEvent | null;
  isDemo?: boolean;
}

const COUNTDOWN_THEMES: Record<
  CountdownColor,
  {
    accent: string;
    secondary: string;
    glow: string;
    border: string;
    gradient: string;
    pillText: string;
  }
> = {
  cyan: {
    accent: '#22d3ee',
    secondary: '#3b82f6',
    glow: 'rgba(34, 211, 238, 0.45)',
    border: 'rgba(34, 211, 238, 0.45)',
    gradient: 'linear-gradient(135deg, #06b6d4, #3b82f6)',
    pillText: '#04131c',
  },
  'neon-green': {
    accent: '#22c55e',
    secondary: '#10b981',
    glow: 'rgba(34, 197, 94, 0.45)',
    border: 'rgba(34, 197, 94, 0.45)',
    gradient: 'linear-gradient(135deg, #22c55e, #059669)',
    pillText: '#03190d',
  },
  'cyber-pink': {
    accent: '#f43f5e',
    secondary: '#ec4899',
    glow: 'rgba(236, 72, 153, 0.48)',
    border: 'rgba(236, 72, 153, 0.48)',
    gradient: 'linear-gradient(135deg, #f43f5e, #d946ef)',
    pillText: '#1e0412',
  },
  'sunset-gold': {
    accent: '#fbbf24',
    secondary: '#f97316',
    glow: 'rgba(251, 191, 36, 0.45)',
    border: 'rgba(251, 191, 36, 0.48)',
    gradient: 'linear-gradient(135deg, #fbbf24, #f97316)',
    pillText: '#1c1002',
  },
  crimson: {
    accent: '#ef4444',
    secondary: '#dc2626',
    glow: 'rgba(239, 68, 68, 0.45)',
    border: 'rgba(239, 68, 68, 0.5)',
    gradient: 'linear-gradient(135deg, #ef4444, #b91c1c)',
    pillText: '#ffffff',
  },
  violet: {
    accent: '#a855f7',
    secondary: '#7c3aed',
    glow: 'rgba(168, 85, 247, 0.5)',
    border: 'rgba(168, 85, 247, 0.5)',
    gradient: 'linear-gradient(135deg, #a855f7, #6d28d9)',
    pillText: '#ffffff',
  },
};

const SOURCE_BADGE_STYLE: Record<
  CountdownAddEvent['source'],
  { icon: string; color: string; glow: string; tag: string }
> = {
  sub: {
    icon: '⭐',
    color: '#c084fc',
    glow: 'rgba(168, 85, 247, 0.65)',
    tag: 'SUB',
  },
  donation: {
    icon: '💸',
    color: '#4ade80',
    glow: 'rgba(74, 222, 128, 0.65)',
    tag: 'DONO',
  },
  cheer: {
    icon: '⚡',
    color: '#38bdf8',
    glow: 'rgba(56, 189, 248, 0.65)',
    tag: 'BITS',
  },
  manual: {
    icon: '⏱️',
    color: '#34d399',
    glow: 'rgba(52, 211, 153, 0.65)',
    tag: 'ADDED',
  },
};

export const CountdownTimer: React.FC<CountdownTimerProps> = ({
  visible = false,
  title = 'SUBATHON',
  isRunning = false,
  endTimestamp = null,
  pausedRemainingMs = 3600000,
  startSeconds = 3600,
  design = 'glass',
  color = 'cyan',
  position = 'top-center',
  showBackground = true,
  scale = 1,
  x = 0,
  y = 0,
  lastAddEvent = null,
  isDemo = false,
}) => {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [activeBurst, setActiveBurst] = useState<CountdownAddEvent | null>(null);
  const lastSeenEventIdRef = useRef<string | null>(null);
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Accurate clock tick (synced to UTC endTimestamp when running)
  useEffect(() => {
    if (!isRunning || (!visible && !isDemo)) return;

    const immediate = setTimeout(() => setNowMs(Date.now()), 0);
    const interval = setInterval(() => setNowMs(Date.now()), 250);
    return () => {
      clearTimeout(immediate);
      clearInterval(interval);
    };
  }, [isRunning, visible, isDemo]);

  // Trigger added-time animation whenever a fresh event arrives
  useEffect(() => {
    if (!lastAddEvent || !lastAddEvent.id) return;
    if (lastSeenEventIdRef.current === lastAddEvent.id) return;
    lastSeenEventIdRef.current = lastAddEvent.id;

    // Skip stale historical events on initial page load (>12s old)
    if (Date.now() - lastAddEvent.timestamp > 12000) return;

    const triggerTimer = setTimeout(() => {
      setActiveBurst(lastAddEvent);
    }, 0);
    if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
    burstTimerRef.current = setTimeout(() => {
      setActiveBurst(null);
    }, 3400);

    return () => clearTimeout(triggerTimer);
  }, [lastAddEvent]);

  useEffect(() => {
    return () => {
      if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
    };
  }, []);

  const displaySeconds = useMemo(
    () =>
      getCountdownDisplaySeconds(
        {
          countdownIsRunning: isRunning,
          countdownEndTimestamp: endTimestamp,
          countdownPausedRemainingMs: pausedRemainingMs,
          countdownStartSeconds: startSeconds,
        },
        nowMs
      ),
    [isRunning, endTimestamp, pausedRemainingMs, startSeconds, nowMs]
  );

  const theme = COUNTDOWN_THEMES[color] || COUNTDOWN_THEMES.cyan;
  const formattedClock = useMemo(() => formatSecondsClock(displaySeconds), [displaySeconds]);
  const isFinished = displaySeconds <= 0;
  const cleanTitle = (title || '').trim();
  const hideChrome = !showBackground || design === 'minimal-glow';

  const positionStyle = useMemo((): React.CSSProperties => {
    if (isDemo) {
      return {
        position: 'relative',
        transform: 'none',
        transformOrigin: 'center center',
      };
    }

    const base: React.CSSProperties = { position: 'fixed', zIndex: 998, pointerEvents: 'none' };
    switch (position) {
      case 'top-left':
        return {
          ...base,
          top: '20px',
          left: '20px',
          transform: `translate(${x}px, ${y}px) scale(${scale})`,
          transformOrigin: 'top left',
        };
      case 'top-right':
        return {
          ...base,
          top: '20px',
          right: '20px',
          transform: `translate(${x}px, ${y}px) scale(${scale})`,
          transformOrigin: 'top right',
        };
      case 'bottom-left':
        return {
          ...base,
          bottom: '24px',
          left: '20px',
          transform: `translate(${x}px, ${-y}px) scale(${scale})`,
          transformOrigin: 'bottom left',
        };
      case 'bottom-right':
        return {
          ...base,
          bottom: '24px',
          right: '20px',
          transform: `translate(${x}px, ${-y}px) scale(${scale})`,
          transformOrigin: 'bottom right',
        };
      case 'bottom-center':
        return {
          ...base,
          bottom: '24px',
          left: '50%',
          transform: `translate(calc(-50% + ${x}px), ${-y}px) scale(${scale})`,
          transformOrigin: 'bottom center',
        };
      case 'top-center':
      default:
        return {
          ...base,
          top: '20px',
          left: '50%',
          transform: `translate(calc(-50% + ${x}px), ${y}px) scale(${scale})`,
          transformOrigin: 'top center',
        };
    }
  }, [isDemo, position, x, y, scale]);

  const burstMeta = useMemo(() => {
    if (!activeBurst) return null;
    const isNegative = activeBurst.seconds < 0;
    const meta = SOURCE_BADGE_STYLE[activeBurst.source] || SOURCE_BADGE_STYLE.manual;
    const addedText = formatAddedTimeText(activeBurst.seconds);
    const detail = activeBurst.username
      ? `${activeBurst.username}${activeBurst.label ? ` • ${activeBurst.label}` : ''}`
      : (activeBurst.label || meta.tag);
    return {
      id: activeBurst.id,
      isNegative,
      icon: isNegative ? '➖' : meta.icon,
      color: isNegative ? '#f87171' : meta.color,
      glow: isNegative ? 'rgba(248, 113, 113, 0.55)' : meta.glow,
      addedText,
      detail,
    };
  }, [activeBurst]);

  const isBottomAnchor = !isDemo && position.startsWith('bottom');

  return (
    <div
      className={`cd-root ${visible || isDemo ? 'cd-visible' : 'cd-hidden'}`}
      style={positionStyle}
    >
      <div
        key={burstMeta ? `burst-${burstMeta.id}` : 'idle'}
        className={`cd-shell cd-design-${design} ${hideChrome ? 'cd-no-bg' : ''} ${burstMeta ? (burstMeta.isNegative ? 'cd-burst-neg' : 'cd-burst-pos') : ''} ${isFinished ? 'cd-finished' : ''}`}
      >
        {/* Expanding shockwave pulse ring when time is added */}
        {burstMeta && !burstMeta.isNegative && <div className="cd-shockwave" />}

        {/* Diagonal light sheen sweep on add */}
        {burstMeta && !burstMeta.isNegative && <div className="cd-sheen" />}

        {/* Tactical corner brackets */}
        {design === 'tactical-hud' && showBackground && (
          <>
            <span className="cd-bracket cd-tl" />
            <span className="cd-bracket cd-tr" />
            <span className="cd-bracket cd-bl" />
            <span className="cd-bracket cd-br" />
          </>
        )}

        {/* Broadcast Pill split header block */}
        {design === 'broadcast-pill' ? (
          <div className="cd-broadcast-row">
            <div className="cd-broadcast-tag">
              <span className={`cd-status-dot ${isRunning ? 'is-live' : 'is-paused'}`} />
              <span>{cleanTitle || 'TIMER'}</span>
            </div>
            <div className="cd-broadcast-clock-wrap">
              <span className={`cd-clock ${burstMeta ? 'cd-digit-pop' : ''}`}>
                {formattedClock}
              </span>
              {!isRunning && !isFinished && <span className="cd-mini-state">PAUSED</span>}
              {isFinished && <span className="cd-mini-state is-done">DONE</span>}
            </div>
          </div>
        ) : (
          <div className="cd-standard-content">
            {(cleanTitle || !isRunning || isFinished || design === 'tactical-hud') && (
              <div className="cd-header-row">
                <span className="cd-title-group">
                  <span className={`cd-status-dot ${isRunning ? 'is-live' : 'is-paused'}`} />
                  {cleanTitle && <span className="cd-title">{cleanTitle}</span>}
                  {!cleanTitle && design === 'tactical-hud' && <span className="cd-title">SYS // TIMER</span>}
                </span>
                <span className={`cd-state-badge ${isRunning ? 'is-live' : isFinished ? 'is-done' : 'is-paused'}`}>
                  {isFinished ? 'TIME UP' : isRunning ? 'LIVE' : 'PAUSED'}
                </span>
              </div>
            )}
            <div className={`cd-clock ${burstMeta ? 'cd-digit-pop' : ''}`}>
              {formattedClock}
            </div>
            {design === 'minimal-glow' && <div className="cd-minimal-bar" />}
          </div>
        )}

        {/* Floating Added-Time Burst Pill + Sparkles */}
        {burstMeta && (
          <div
            className={`cd-added-toast ${isBottomAnchor ? 'anchor-top' : 'anchor-bottom'}`}
            style={
              {
                '--burst-color': burstMeta.color,
                '--burst-glow': burstMeta.glow,
              } as React.CSSProperties
            }
          >
            {!burstMeta.isNegative && (
              <>
                <span className="cd-sparkle sp-1">✨</span>
                <span className="cd-sparkle sp-2">✦</span>
                <span className="cd-sparkle sp-3">✨</span>
              </>
            )}
            <span className="cd-added-icon">{burstMeta.icon}</span>
            <span className="cd-added-time">{burstMeta.addedText}</span>
            {burstMeta.detail && <span className="cd-added-detail">{burstMeta.detail}</span>}
          </div>
        )}
      </div>

      <style jsx>{`
        .cd-root {
          user-select: none;
        }
        .cd-visible {
          opacity: 1;
          visibility: visible;
          transition: opacity 0.35s ease, transform 0.35s cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 0s;
        }
        .cd-hidden {
          opacity: 0;
          visibility: hidden;
          transition: opacity 0.35s ease, transform 0.35s cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 0.35s;
        }

        .cd-shell {
          position: relative;
          display: inline-flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          min-width: 210px;
          color: #ffffff;
          transition: box-shadow 0.3s ease, border-color 0.3s ease;
          --cd-accent: ${theme.accent};
          --cd-secondary: ${theme.secondary};
          --cd-glow: ${theme.glow};
          --cd-border: ${theme.border};
          --cd-gradient: ${theme.gradient};
          --cd-pill-text: ${theme.pillText};
        }

        .cd-standard-content {
          position: relative;
          z-index: 2;
          display: flex;
          flex-direction: column;
          align-items: center;
          width: 100%;
          gap: 4px;
        }

        .cd-header-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          width: 100%;
          gap: 12px;
        }

        .cd-title-group {
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }

        .cd-status-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          display: inline-block;
          flex-shrink: 0;
        }
        .cd-status-dot.is-live {
          background: var(--cd-accent);
          box-shadow: 0 0 8px var(--cd-accent);
          animation: cdPulseDot 1.4s ease-in-out infinite;
        }
        .cd-status-dot.is-paused {
          background: #94a3b8;
          opacity: 0.75;
        }

        .cd-title {
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.14em;
          text-transform: uppercase;
          color: rgba(255, 255, 255, 0.88);
          white-space: nowrap;
        }

        .cd-state-badge {
          font-size: 9.5px;
          font-weight: 800;
          letter-spacing: 0.1em;
          padding: 2px 6px;
          border-radius: 999px;
          text-transform: uppercase;
        }
        .cd-state-badge.is-live {
          color: var(--cd-accent);
          background: rgba(255, 255, 255, 0.08);
          border: 1px solid rgba(255, 255, 255, 0.14);
        }
        .cd-state-badge.is-paused {
          color: #cbd5e1;
          background: rgba(148, 163, 184, 0.16);
          border: 1px solid rgba(148, 163, 184, 0.3);
        }
        .cd-state-badge.is-done {
          color: #fca5a5;
          background: rgba(239, 68, 68, 0.25);
          border: 1px solid rgba(239, 68, 68, 0.5);
        }

        .cd-clock {
          font-variant-numeric: tabular-nums;
          line-height: 1.05;
          letter-spacing: 0.04em;
          font-weight: 900;
          white-space: nowrap;
        }

        /* === DESIGN 1: FROSTED GLASS CAPSULE === */
        .cd-design-glass {
          padding: 10px 20px 12px;
          border-radius: 16px;
          background: linear-gradient(160deg, rgba(16, 20, 30, 0.86), rgba(9, 12, 20, 0.78));
          backdrop-filter: blur(12px);
          border: 1.5px solid var(--cd-border);
          box-shadow: 0 10px 30px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.14), 0 0 18px var(--cd-glow);
          font-family: var(--font-montserrat), 'Inter', sans-serif;
        }
        .cd-design-glass .cd-clock {
          font-size: 36px;
          font-family: var(--font-inter), 'JetBrains Mono', monospace;
          text-shadow: 0 2px 12px var(--cd-glow), 0 2px 4px rgba(0, 0, 0, 0.9);
        }

        /* === DESIGN 2: CYBERPUNK NEON HUD === */
        .cd-design-neon-cyber {
          padding: 11px 24px 13px;
          background: linear-gradient(135deg, rgba(10, 8, 24, 0.92), rgba(20, 14, 38, 0.88));
          border: 2px solid var(--cd-accent);
          clip-path: polygon(14px 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%, 0 14px);
          box-shadow: 0 0 22px var(--cd-glow), inset 0 0 18px rgba(255, 255, 255, 0.06);
        }
        .cd-design-neon-cyber .cd-title {
          color: var(--cd-accent);
          text-shadow: 0 0 8px var(--cd-glow);
        }
        .cd-design-neon-cyber .cd-clock {
          font-size: 38px;
          font-family: var(--font-russo), 'Orbitron', sans-serif;
          color: #ffffff;
          text-shadow: 0 0 10px var(--cd-accent), 0 0 24px var(--cd-glow), 2px 2px 0 rgba(0, 0, 0, 0.95);
        }

        /* === DESIGN 3: IRL BROADCAST PILL === */
        .cd-design-broadcast-pill {
          border-radius: 999px;
          background: rgba(12, 15, 22, 0.92);
          border: 1.5px solid rgba(255, 255, 255, 0.16);
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6);
          padding: 4px;
          min-width: auto;
          overflow: visible;
        }
        .cd-broadcast-row {
          position: relative;
          z-index: 2;
          display: flex;
          align-items: center;
          gap: 12px;
        }
        .cd-broadcast-tag {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          padding: 8px 14px;
          border-radius: 999px;
          background: var(--cd-gradient);
          color: var(--cd-pill-text);
          font-family: var(--font-montserrat), sans-serif;
          font-size: 12px;
          font-weight: 900;
          letter-spacing: 0.1em;
          text-transform: uppercase;
          text-shadow: none;
          box-shadow: 0 2px 10px var(--cd-glow);
        }
        .cd-broadcast-tag .cd-status-dot.is-live {
          background: currentColor;
          box-shadow: none;
        }
        .cd-broadcast-clock-wrap {
          display: inline-flex;
          align-items: baseline;
          gap: 8px;
          padding-right: 16px;
        }
        .cd-design-broadcast-pill .cd-clock {
          font-size: 28px;
          font-family: var(--font-inter), monospace;
          text-shadow: 0 2px 4px rgba(0, 0, 0, 0.9);
        }
        .cd-mini-state {
          font-size: 10px;
          font-weight: 800;
          letter-spacing: 0.08em;
          color: #94a3b8;
        }
        .cd-mini-state.is-done {
          color: #f87171;
        }

        /* === DESIGN 4: RETRO ARCADE SCOREBOARD === */
        .cd-design-arcade-retro {
          padding: 10px 18px 12px;
          background: #0d0f17;
          border: 2px solid var(--cd-accent);
          border-radius: 6px;
          box-shadow: 4px 4px 0 #000000, 0 0 14px var(--cd-glow), inset 0 0 0 1px rgba(255, 255, 255, 0.08);
          font-family: var(--font-courier), 'Courier New', monospace;
        }
        .cd-design-arcade-retro .cd-title {
          font-family: var(--font-courier), monospace;
          color: var(--cd-accent);
        }
        .cd-design-arcade-retro .cd-clock {
          font-size: 34px;
          font-family: var(--font-courier), 'Courier New', monospace;
          letter-spacing: 0.08em;
          color: #f8fafc;
          text-shadow: 0 0 10px var(--cd-glow), 2px 2px 0 #000;
        }

        /* === DESIGN 5: TACTICAL HUD FRAME === */
        .cd-design-tactical-hud {
          padding: 10px 22px 10px;
          background: rgba(8, 12, 18, 0.72);
          border: 1px solid rgba(255, 255, 255, 0.14);
          border-radius: 4px;
          box-shadow: 0 8px 20px rgba(0, 0, 0, 0.5);
        }
        .cd-design-tactical-hud .cd-clock {
          font-size: 44px;
          font-family: var(--font-bebas), var(--font-oswald), Impact, sans-serif;
          letter-spacing: 0.06em;
          line-height: 0.96;
          text-shadow: 2px 2px 0 #000, 0 0 14px var(--cd-glow);
        }
        .cd-bracket {
          position: absolute;
          width: 10px;
          height: 10px;
          border-color: var(--cd-accent);
          border-style: solid;
          pointer-events: none;
          z-index: 3;
        }
        .cd-tl { top: -1px; left: -1px; border-width: 2.5px 0 0 2.5px; }
        .cd-tr { top: -1px; right: -1px; border-width: 2.5px 2.5px 0 0; }
        .cd-bl { bottom: -1px; left: -1px; border-width: 0 0 2.5px 2.5px; }
        .cd-br { bottom: -1px; right: -1px; border-width: 0 2.5px 2.5px 0; }

        /* === DESIGN 6: MINIMAL FLOATING GLOW (OR NO-BG FALLBACK) === */
        .cd-design-minimal-glow,
        .cd-shell.cd-no-bg {
          background: transparent !important;
          backdrop-filter: none !important;
          border-color: transparent !important;
          box-shadow: none !important;
          padding: 6px 12px;
        }
        .cd-design-minimal-glow .cd-clock,
        .cd-shell.cd-no-bg .cd-clock {
          font-size: 42px;
          font-family: var(--font-bebas), var(--font-montserrat), sans-serif;
          text-shadow:
            1.5px 1.5px 0 #000,
            -1.5px -1.5px 0 #000,
            1.5px -1.5px 0 #000,
            -1.5px 1.5px 0 #000,
            0 4px 14px var(--cd-glow);
        }
        .cd-design-minimal-glow .cd-title,
        .cd-shell.cd-no-bg .cd-title {
          text-shadow: 1px 1px 0 #000, -1px -1px 0 #000, 0 2px 6px #000;
        }
        .cd-minimal-bar {
          width: 100%;
          height: 3px;
          border-radius: 999px;
          background: var(--cd-gradient);
          box-shadow: 0 0 12px var(--cd-glow);
          margin-top: 2px;
        }

        /* === ADDED TIME ANIMATIONS === */
        .cd-burst-pos {
          animation: cdCardJump 0.65s cubic-bezier(0.22, 1, 0.36, 1);
        }
        .cd-burst-neg {
          animation: cdCardNudge 0.45s ease;
        }
        .cd-digit-pop {
          animation: cdDigitPop 0.7s cubic-bezier(0.34, 1.56, 0.64, 1);
          color: #ffffff;
        }

        .cd-shockwave {
          position: absolute;
          inset: -4px;
          border-radius: inherit;
          border: 2.5px solid var(--cd-accent);
          box-shadow: 0 0 22px var(--cd-glow);
          pointer-events: none;
          z-index: 1;
          animation: cdShockwaveRing 1.05s cubic-bezier(0.16, 1, 0.3, 1) forwards;
        }

        .cd-sheen {
          position: absolute;
          inset: 0;
          border-radius: inherit;
          overflow: hidden;
          pointer-events: none;
          z-index: 3;
        }
        .cd-sheen::after {
          content: '';
          position: absolute;
          top: -30%;
          left: -60%;
          width: 55%;
          height: 160%;
          background: linear-gradient(
            105deg,
            transparent 0%,
            rgba(255, 255, 255, 0.35) 50%,
            transparent 100%
          );
          transform: skewX(-18deg);
          animation: cdSheenSweep 0.85s ease-out forwards;
        }

        .cd-added-toast {
          position: absolute;
          left: 50%;
          transform: translateX(-50%);
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 5px 12px;
          border-radius: 999px;
          background: rgba(10, 14, 22, 0.94);
          border: 1.5px solid var(--burst-color);
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.65), 0 0 16px var(--burst-glow);
          white-space: nowrap;
          z-index: 20;
          pointer-events: none;
        }
        .cd-added-toast.anchor-bottom {
          top: calc(100% + 10px);
          animation: cdToastPopDown 3.3s cubic-bezier(0.22, 1, 0.36, 1) forwards;
        }
        .cd-added-toast.anchor-top {
          bottom: calc(100% + 10px);
          animation: cdToastPopUp 3.3s cubic-bezier(0.22, 1, 0.36, 1) forwards;
        }

        .cd-added-icon {
          font-size: 13px;
          line-height: 1;
        }
        .cd-added-time {
          font-family: var(--font-montserrat), sans-serif;
          font-size: 13px;
          font-weight: 900;
          color: var(--burst-color);
          text-shadow: 0 0 10px var(--burst-glow);
          letter-spacing: 0.03em;
        }
        .cd-added-detail {
          font-family: var(--font-inter), sans-serif;
          font-size: 11px;
          font-weight: 700;
          color: rgba(255, 255, 255, 0.88);
          padding-left: 4px;
          border-left: 1px solid rgba(255, 255, 255, 0.2);
          max-width: 170px;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .cd-sparkle {
          position: absolute;
          font-size: 12px;
          color: var(--burst-color);
          pointer-events: none;
          opacity: 0;
        }
        .sp-1 {
          top: -8px;
          left: -10px;
          animation: cdSparkleFloat 1.2s ease-out 0.05s forwards;
        }
        .sp-2 {
          top: -12px;
          right: 12px;
          animation: cdSparkleFloat 1.3s ease-out 0.15s forwards;
        }
        .sp-3 {
          bottom: -6px;
          right: -12px;
          animation: cdSparkleFloat 1.25s ease-out 0.2s forwards;
        }

        .cd-finished .cd-clock {
          color: #f87171;
          text-shadow: 0 0 12px rgba(248, 113, 113, 0.65);
        }

        @keyframes cdPulseDot {
          0%, 100% { transform: scale(1); opacity: 1; }
          50% { transform: scale(1.35); opacity: 0.65; }
        }

        @keyframes cdCardJump {
          0% { transform: scale(1); }
          30% { transform: scale(1.06); }
          65% { transform: scale(0.985); }
          100% { transform: scale(1); }
        }

        @keyframes cdCardNudge {
          0%, 100% { transform: translateX(0); }
          30% { transform: translateX(-3px); }
          65% { transform: translateX(3px); }
        }

        @keyframes cdDigitPop {
          0% { transform: scale(1); filter: brightness(1); }
          30% { transform: scale(1.16); filter: brightness(1.35); }
          100% { transform: scale(1); filter: brightness(1); }
        }

        @keyframes cdShockwaveRing {
          0% { transform: scale(0.96); opacity: 0.95; }
          100% { transform: scale(1.16); opacity: 0; }
        }

        @keyframes cdSheenSweep {
          0% { left: -60%; }
          100% { left: 135%; }
        }

        @keyframes cdToastPopDown {
          0% { opacity: 0; transform: translate(-50%, -10px) scale(0.65); }
          12% { opacity: 1; transform: translate(-50%, 3px) scale(1.08); }
          20% { opacity: 1; transform: translate(-50%, 0) scale(1); }
          82% { opacity: 1; transform: translate(-50%, 0) scale(1); }
          100% { opacity: 0; transform: translate(-50%, 10px) scale(0.92); }
        }

        @keyframes cdToastPopUp {
          0% { opacity: 0; transform: translate(-50%, 10px) scale(0.65); }
          12% { opacity: 1; transform: translate(-50%, -3px) scale(1.08); }
          20% { opacity: 1; transform: translate(-50%, 0) scale(1); }
          82% { opacity: 1; transform: translate(-50%, 0) scale(1); }
          100% { opacity: 0; transform: translate(-50%, -10px) scale(0.92); }
        }

        @keyframes cdSparkleFloat {
          0% { opacity: 0; transform: scale(0.4) translateY(4px); }
          30% { opacity: 1; transform: scale(1.15) translateY(-4px); }
          100% { opacity: 0; transform: scale(0.7) translateY(-16px); }
        }
      `}</style>
    </div>
  );
};

export default CountdownTimer;

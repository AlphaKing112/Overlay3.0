'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UrlItem } from '@/types/settings';
import { clampUrlOffset, clampUrlScale, getUrlDimensions } from '@/utils/url-utils';

type PreviewBackdrop = 'irl' | 'black' | 'checker';
type PreviewDataMode = 'live' | 'sample';

interface DragSession {
  urlId: string;
  mode: 'move' | 'resize';
  kind: 'embed' | 'text';
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startX: number;
  startY: number;
  startScale: number;
  baseWidth: number;
  baseHeight: number;
  latestUrls: UrlItem[];
}

interface PanSession {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startPanX: number;
  startPanY: number;
}

interface PinchSession {
  startDist: number;
  startZoom: number;
  startMidX: number;
  startMidY: number;
  startPanX: number;
  startPanY: number;
}

const BOX_COLORS = [
  '#38bdf8', // sky
  '#a855f7', // purple
  '#22c55e', // emerald
  '#f59e0b', // amber
  '#ec4899', // pink
  '#14b8a6', // teal
];

const TEXT_BOX_BASE_WIDTH = 360;
const TEXT_BOX_BASE_HEIGHT = 52;
const TEXT_STACK_STEP = 48;

function clampZoom(z: number): number {
  return Math.round(Math.min(3.5, Math.max(1, z)) * 100) / 100;
}

export function OverlayPreviewModal({
  isOpen,
  onClose,
  urls,
  onUpdateUrls,
}: {
  isOpen: boolean;
  onClose: () => void;
  urls?: UrlItem[];
  onUpdateUrls?: (nextUrls: UrlItem[], commit: boolean) => void;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const panSessionRef = useRef<PanSession | null>(null);
  const pinchSessionRef = useRef<PinchSession | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());

  const [backdrop, setBackdrop] = useState<PreviewBackdrop>('irl');
  const [dataMode, setDataMode] = useState<PreviewDataMode>('live');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [showUrlBoxes, setShowUrlBoxes] = useState(true);
  const [selectedUrlId, setSelectedUrlId] = useState<string | null>(null);
  const [activeDragId, setActiveDragId] = useState<string | null>(null);
  const [stageZoom, setStageZoom] = useState(1);
  const [stagePan, setStagePan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 960,
    height: 540,
  });

  const activeUrls = useMemo(() => (urls || []).filter((u) => u.active), [urls]);
  const hasAnyUrls = (urls || []).length > 0;
  const effectiveSelectedId = useMemo(() => {
    if (selectedUrlId && activeUrls.some((u) => u.id === selectedUrlId)) {
      return selectedUrlId;
    }
    return activeUrls[0]?.id ?? null;
  }, [selectedUrlId, activeUrls]);

  const selectedUrl = useMemo(
    () => activeUrls.find((u) => u.id === effectiveSelectedId) || null,
    [activeUrls, effectiveSelectedId]
  );

  const stackedTextIds = useMemo(() => {
    return activeUrls
      .filter((u) => (!u.type || u.type === 'text') && (u.x || 0) === 0 && (u.y || 0) === 0 && (u.scale ?? 1) === 1)
      .map((u) => u.id);
  }, [activeUrls]);

  // Robust iOS Safari body scroll-lock (stops pull-to-refresh & rubber-band while Preview is open)
  useEffect(() => {
    if (!isOpen) return;

    const scrollY = window.scrollY;
    const prevBodyStyle = {
      overflow: document.body.style.overflow,
      position: document.body.style.position,
      top: document.body.style.top,
      left: document.body.style.left,
      right: document.body.style.right,
      width: document.body.style.width,
      overscrollBehaviorY: document.documentElement.style.overscrollBehaviorY,
    };

    document.documentElement.style.overscrollBehaviorY = 'none';
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.top = `-${scrollY}px`;
    document.body.style.left = '0';
    document.body.style.right = '0';
    document.body.style.width = '100%';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.documentElement.style.overscrollBehaviorY = prevBodyStyle.overscrollBehaviorY;
      document.body.style.overflow = prevBodyStyle.overflow;
      document.body.style.position = prevBodyStyle.position;
      document.body.style.top = prevBodyStyle.top;
      document.body.style.left = prevBodyStyle.left;
      document.body.style.right = prevBodyStyle.right;
      document.body.style.width = prevBodyStyle.width;
      window.scrollTo(0, scrollY);
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;

    const measure = () => {
      const el = stageRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize((prev) => {
          // Ignore sub-2px Safari toolbar jitter so WebKit doesn't re-layout continuously
          if (Math.abs(prev.width - rect.width) <= 2 && Math.abs(prev.height - rect.height) <= 2) {
            return prev;
          }
          return { width: rect.width, height: rect.height };
        });
      }
    };

    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro && stageRef.current) ro.observe(stageRef.current);
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);

    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, [isOpen]);

  const clampPan = useCallback(
    (panX: number, panY: number, zoom: number) => {
      if (zoom <= 1.01) return { x: 0, y: 0 };
      const maxPanX = (stageSize.width * (zoom - 1)) / 2 + 80;
      const maxPanY = (stageSize.height * (zoom - 1)) / 2 + 80;
      return {
        x: Math.min(maxPanX, Math.max(-maxPanX, panX)),
        y: Math.min(maxPanY, Math.max(-maxPanY, panY)),
      };
    },
    [stageSize.height, stageSize.width]
  );

  const resetZoom = useCallback(() => {
    setStageZoom(1);
    setStagePan({ x: 0, y: 0 });
  }, []);

  const stepStageZoom = useCallback(
    (delta: number) => {
      setStageZoom((prev) => {
        const next = clampZoom(prev + delta);
        if (next <= 1.01) {
          setStagePan({ x: 0, y: 0 });
        } else {
          setStagePan((p) => clampPan(p.x, p.y, next));
        }
        return next;
      });
    },
    [clampPan]
  );

  if (!isOpen || typeof document === 'undefined') return null;

  const isPortrait = stageSize.height > stageSize.width;
  const padX = stageSize.width < 640 ? 8 : 20;
  const padY = stageSize.height < 480 ? 6 : 16;
  const availW = Math.max(200, stageSize.width - padX * 2);
  const availH = Math.max(120, stageSize.height - padY * 2);
  const fitScale = Math.min(availW / 1920, availH / 1080);
  const scaledWidth = Math.round(1920 * fitScale);
  const scaledHeight = Math.round(1080 * fitScale);
  const effectiveScale = fitScale * stageZoom;
  const invScale = 1 / Math.max(effectiveScale, 0.08);
  const isCompactViewport = effectiveScale < 0.45 || stageSize.width < 640;
  const borderPx = Math.max(1.5, Math.round(2 * invScale));
  const gripScreenPx = isCompactViewport ? 18 : 20;
  const gripSize = Math.round(gripScreenPx * invScale);
  const gripInset = Math.round(2 * invScale);

  const iframeSrc = `/overlay?preview=1${dataMode === 'sample' ? '&demo=1' : ''}&t=${reloadNonce}`;
  const externalHref = `/overlay?preview=1${dataMode === 'sample' ? '&demo=1' : ''}`;

  const computeUrlGeometry = (u: UrlItem) => {
    const kind: 'embed' | 'text' = u.type === 'embed' ? 'embed' : 'text';
    const uScale = u.scale ?? 1;

    if (kind === 'embed') {
      const dims = getUrlDimensions(u.resolution);
      const width = dims.width * uScale;
      const height = dims.height * uScale;
      return {
        kind,
        baseWidth: dims.width,
        baseHeight: dims.height,
        left: u.x || 0,
        top: u.y || 0,
        width,
        height,
        effectiveStartY: u.y || 0,
      };
    }

    const stackIdx = stackedTextIds.indexOf(u.id);
    const stackLift = stackIdx >= 0 ? (stackedTextIds.length - 1 - stackIdx) * TEXT_STACK_STEP : 0;
    const width = TEXT_BOX_BASE_WIDTH * uScale;
    const height = TEXT_BOX_BASE_HEIGHT * uScale;
    const bottomFromCanvas = 10 - (u.y || 0) + stackLift;
    const left = 10 + (u.x || 0);
    const top = 1080 - bottomFromCanvas - height;

    return {
      kind,
      baseWidth: TEXT_BOX_BASE_WIDTH,
      baseHeight: TEXT_BOX_BASE_HEIGHT,
      left,
      top,
      width,
      height,
      effectiveStartY: stackIdx >= 0 ? -stackLift : (u.y || 0),
    };
  };

  const renderedBoxes = activeUrls
    .map((u, idx) => {
      const geo = computeUrlGeometry(u);
      return {
        url: u,
        index: idx,
        color: BOX_COLORS[idx % BOX_COLORS.length],
        geo,
        area: geo.width * geo.height,
      };
    })
    .sort((a, b) => {
      if (a.url.id === effectiveSelectedId) return 1;
      if (b.url.id === effectiveSelectedId) return -1;
      return b.area - a.area;
    });

  // In-canvas two-finger pinch zoom & background pan so mobile Safari never triggers pull-to-refresh or GPU crashes
  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2) {
      // Cancel any single-finger drag or pan cleanly and begin pinch-zoom
      dragSessionRef.current = null;
      panSessionRef.current = null;
      setActiveDragId(null);

      const pts = Array.from(pointersRef.current.values());
      const dx = pts[0].x - pts[1].x;
      const dy = pts[0].y - pts[1].y;
      pinchSessionRef.current = {
        startDist: Math.max(10, Math.hypot(dx, dy)),
        startZoom: stageZoom,
        startMidX: (pts[0].x + pts[1].x) / 2,
        startMidY: (pts[0].y + pts[1].y) / 2,
        startPanX: stagePan.x,
        startPanY: stagePan.y,
      };
      return;
    }

    if (pointersRef.current.size === 1 && !dragSessionRef.current && stageZoom > 1.01) {
      panSessionRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startPanX: stagePan.x,
        startPanY: stagePan.y,
      };
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {}
    }
  };

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (pointersRef.current.size === 2 && pinchSessionRef.current) {
      e.preventDefault();
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.max(10, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const ps = pinchSessionRef.current;

      const nextZoom = clampZoom(ps.startZoom * (dist / ps.startDist));
      const nextPan = clampPan(
        ps.startPanX + (midX - ps.startMidX),
        ps.startPanY + (midY - ps.startMidY),
        nextZoom
      );
      setStageZoom(nextZoom);
      setStagePan(nextPan);
      return;
    }

    const pan = panSessionRef.current;
    if (pan && pan.pointerId === e.pointerId) {
      e.preventDefault();
      setStagePan(
        clampPan(
          pan.startPanX + (e.clientX - pan.startClientX),
          pan.startPanY + (e.clientY - pan.startClientY),
          stageZoom
        )
      );
    }
  };

  const handleStagePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);

    if (pointersRef.current.size < 2) {
      pinchSessionRef.current = null;
    }

    if (panSessionRef.current?.pointerId === e.pointerId) {
      panSessionRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {}
    }
  };

  const handleStageWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      stepStageZoom(e.deltaY < 0 ? 0.25 : -0.25);
    }
  };

  const handleBoxPointerDown = (
    e: React.PointerEvent<HTMLElement>,
    u: UrlItem,
    mode: 'move' | 'resize'
  ) => {
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // If user places a second finger to pinch-zoom, let stage handle two-finger zoom smoothly
    if (pointersRef.current.size >= 2) {
      dragSessionRef.current = null;
      setActiveDragId(null);
      return;
    }

    if (!urls || !onUpdateUrls) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    e.preventDefault();
    e.stopPropagation();

    const geo = computeUrlGeometry(u);
    setSelectedUrlId(u.id);
    setActiveDragId(u.id);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}

    dragSessionRef.current = {
      urlId: u.id,
      mode,
      kind: geo.kind,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startX: u.x || 0,
      startY: mode === 'move' ? geo.effectiveStartY : (u.y || 0),
      startScale: u.scale ?? 1,
      baseWidth: geo.baseWidth,
      baseHeight: geo.baseHeight,
      latestUrls: urls,
    };
  };

  const handleBoxPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pointersRef.current.size >= 2) return;

    const session = dragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId || !onUpdateUrls) return;

    e.preventDefault();
    e.stopPropagation();

    const dxCanvas = (e.clientX - session.startClientX) / effectiveScale;
    const dyCanvas = (e.clientY - session.startClientY) / effectiveScale;

    const nextUrls = session.latestUrls.map((item) => {
      if (item.id !== session.urlId) return item;

      if (session.mode === 'move') {
        return {
          ...item,
          x: clampUrlOffset(session.startX + dxCanvas),
          y: clampUrlOffset(session.startY + dyCanvas),
        };
      }

      const diagSq = session.baseWidth * session.baseWidth + session.baseHeight * session.baseHeight;
      const effectiveDy = session.kind === 'text' ? -dyCanvas : dyCanvas;
      const scaleDelta = diagSq > 0
        ? (dxCanvas * session.baseWidth + effectiveDy * session.baseHeight) / diagSq
        : 0;

      return {
        ...item,
        scale: clampUrlScale(session.startScale + scaleDelta),
      };
    });

    session.latestUrls = nextUrls;
    onUpdateUrls(nextUrls, false);
  };

  const handleBoxPointerEnd = (e: React.PointerEvent<HTMLElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) {
      pinchSessionRef.current = null;
    }

    const session = dragSessionRef.current;
    if (!session || session.pointerId !== e.pointerId) return;

    e.stopPropagation();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {}

    const committedUrls = session.latestUrls;
    dragSessionRef.current = null;
    setActiveDragId(null);

    if (onUpdateUrls) {
      onUpdateUrls(committedUrls, true);
    }
  };

  const nudgeSelectedScale = (delta: number) => {
    if (!selectedUrl || !urls || !onUpdateUrls) return;
    const nextUrls = urls.map((u) =>
      u.id === selectedUrl.id ? { ...u, scale: clampUrlScale((u.scale ?? 1) + delta) } : u
    );
    onUpdateUrls(nextUrls, true);
  };

  const resetSelectedTransform = () => {
    if (!selectedUrl || !urls || !onUpdateUrls) return;
    const nextUrls = urls.map((u) =>
      u.id === selectedUrl.id ? { ...u, x: 0, y: 0, scale: 1 } : u
    );
    onUpdateUrls(nextUrls, true);
  };

  return createPortal(
    <div
      className="overlay-preview-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Live Overlay Preview"
      onClick={onClose}
    >
      <div className="overlay-preview-shell" onClick={(e) => e.stopPropagation()}>
        <div className="overlay-preview-toolbar">
          <div className="overlay-preview-title-group">
            <span className="overlay-preview-badge">1920×1080</span>
            <strong className="overlay-preview-title">👁️ Overlay Preview</strong>
          </div>

          <div className="overlay-preview-controls">
            <div className="overlay-preview-pill-group" role="group" aria-label="Preview zoom">
              <button
                type="button"
                className="overlay-preview-pill"
                onClick={() => stepStageZoom(-0.5)}
                disabled={stageZoom <= 1}
                title="Zoom out preview"
              >
                −
              </button>
              <button
                type="button"
                className={`overlay-preview-pill ${stageZoom > 1 ? 'active' : ''}`}
                onClick={resetZoom}
                title="Reset preview zoom to 100%"
              >
                🔍 {Math.round(stageZoom * 100)}%
              </button>
              <button
                type="button"
                className="overlay-preview-pill"
                onClick={() => stepStageZoom(0.5)}
                disabled={stageZoom >= 3.5}
                title="Zoom in preview"
              >
                +
              </button>
            </div>

            {hasAnyUrls && (
              <button
                type="button"
                className={`overlay-preview-pill overlay-preview-url-toggle ${showUrlBoxes ? 'active' : ''}`}
                onClick={() => setShowUrlBoxes((v) => !v)}
                title="Show draggable & resizable URL overlay boxes"
              >
                🔗 URLs ({activeUrls.length})
              </button>
            )}

            <div className="overlay-preview-pill-group" role="group" aria-label="Preview data mode">
              <button
                type="button"
                className={`overlay-preview-pill ${dataMode === 'live' ? 'active' : ''}`}
                onClick={() => setDataMode('live')}
                title="Show your live stream telemetry & database state"
              >
                🔴 Live
              </button>
              <button
                type="button"
                className={`overlay-preview-pill ${dataMode === 'sample' ? 'active' : ''}`}
                onClick={() => setDataMode('sample')}
                title="Fill sample GPS/Weather/Bitrate data to test layout when offline"
              >
                ✨ Sample
              </button>
            </div>

            <div className="overlay-preview-pill-group" role="group" aria-label="Preview background">
              <button
                type="button"
                className={`overlay-preview-pill ${backdrop === 'irl' ? 'active' : ''}`}
                onClick={() => setBackdrop('irl')}
                title="Simulated IRL street background"
              >
                🌆 IRL
              </button>
              <button
                type="button"
                className={`overlay-preview-pill ${backdrop === 'black' ? 'active' : ''}`}
                onClick={() => setBackdrop('black')}
                title="Pure dark OBS canvas"
              >
                ⬛ Dark
              </button>
              <button
                type="button"
                className={`overlay-preview-pill ${backdrop === 'checker' ? 'active' : ''}`}
                onClick={() => setBackdrop('checker')}
                title="Transparency checkerboard"
              >
                🏁 Grid
              </button>
            </div>

            <button
              type="button"
              className="overlay-preview-action-btn"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="Reload preview"
            >
              🔄
            </button>

            <a
              href={externalHref}
              target="_blank"
              rel="noopener noreferrer"
              className="overlay-preview-action-btn"
              title="Open full page in new tab"
            >
              ↗️ Tab
            </a>

            <button
              type="button"
              className="overlay-preview-close-btn"
              onClick={onClose}
              aria-label="Close preview"
            >
              ✕
            </button>
          </div>
        </div>

        {showUrlBoxes && hasAnyUrls && (
          <div className="overlay-preview-url-bar">
            {activeUrls.length === 0 ? (
              <span className="overlay-preview-url-empty">
                No active URLs enabled — toggle an item ON in Custom Links &amp; Embeds to move or resize it here.
              </span>
            ) : (
              <>
                <div className="overlay-preview-url-chips">
                  {activeUrls.map((u, idx) => {
                    const color = BOX_COLORS[idx % BOX_COLORS.length];
                    const isSelected = u.id === effectiveSelectedId;
                    return (
                      <button
                        key={u.id}
                        type="button"
                        className={`overlay-preview-url-chip ${isSelected ? 'selected' : ''}`}
                        onClick={() => setSelectedUrlId(u.id)}
                        style={{
                          borderColor: isSelected ? color : 'rgba(255,255,255,0.16)',
                          background: isSelected ? `${color}26` : 'rgba(255,255,255,0.05)',
                        }}
                      >
                        <span
                          className="overlay-preview-url-dot"
                          style={{ backgroundColor: color }}
                        />
                        <span>{u.label}</span>
                        <span className="overlay-preview-url-kind">
                          {u.type === 'embed' ? 'EMBED' : 'LINK'}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {selectedUrl && (
                  <div className="overlay-preview-url-hud">
                    <span className="overlay-preview-url-coords">
                      X:{selectedUrl.x || 0} Y:{selectedUrl.y || 0} · {Math.round((selectedUrl.scale ?? 1) * 100)}%
                    </span>
                    {onUpdateUrls && (
                      <div className="overlay-preview-url-actions">
                        <button
                          type="button"
                          className="overlay-preview-step-btn"
                          onClick={() => nudgeSelectedScale(-0.05)}
                          title="Shrink 5%"
                        >
                          −
                        </button>
                        <button
                          type="button"
                          className="overlay-preview-step-btn"
                          onClick={() => nudgeSelectedScale(0.05)}
                          title="Grow 5%"
                        >
                          +
                        </button>
                        <button
                          type="button"
                          className="overlay-preview-step-btn reset"
                          onClick={resetSelectedTransform}
                          title="Reset position & 100% scale"
                        >
                          ↺ Reset
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <div
          className="overlay-preview-stage"
          ref={stageRef}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerEnd}
          onPointerCancel={handleStagePointerEnd}
          onWheel={handleStageWheel}
          style={{
            cursor: stageZoom > 1.01 ? 'grab' : undefined,
          }}
        >
          <div
            className="overlay-preview-zoom-wrap"
            style={{
              transform: `translate(${stagePan.x}px, ${stagePan.y}px) scale(${stageZoom})`,
            }}
          >
            <div
              className={`overlay-preview-frame-wrap bg-${backdrop}`}
              style={{
                width: `${scaledWidth}px`,
                height: `${scaledHeight}px`,
              }}
            >
              <iframe
                key={iframeSrc}
                src={iframeSrc}
                title="Live Stream Overlay Preview"
                className="overlay-preview-iframe"
                style={{
                  width: '1920px',
                  height: '1080px',
                  transform: `scale(${fitScale})`,
                  transformOrigin: 'top left',
                }}
              />

              {showUrlBoxes && activeUrls.length > 0 && (
                <div
                  className="overlay-preview-urls-layer"
                  style={{
                    width: '1920px',
                    height: '1080px',
                    transform: `scale(${fitScale})`,
                    transformOrigin: 'top left',
                  }}
                >
                  {renderedBoxes.map(({ url: u, index, color, geo }) => {
                    const isSelected = u.id === effectiveSelectedId;
                    const isDragging = u.id === activeDragId;
                    const editable = Boolean(onUpdateUrls);
                    const minTouchWidth = Math.max(geo.width, Math.round(56 * invScale));
                    const minTouchHeight = Math.max(geo.height, Math.round(36 * invScale));
                    const isText = geo.kind === 'text';

                    const tagClearance = Math.round(28 * invScale);
                    const tagGap = Math.round(5 * invScale);
                    const hasRoomAbove = geo.top >= tagClearance;
                    const hasRoomBelow = geo.top + minTouchHeight <= 1080 - tagClearance;
                    const alignRight = geo.left > 1320;
                    const tagPosStyle: React.CSSProperties = hasRoomAbove
                      ? {
                          bottom: `${minTouchHeight + tagGap}px`,
                          ...(alignRight ? { right: 0 } : { left: 0 }),
                          transformOrigin: alignRight ? 'bottom right' : 'bottom left',
                        }
                      : hasRoomBelow
                      ? {
                          top: `${minTouchHeight + tagGap}px`,
                          ...(alignRight ? { right: 0 } : { left: 0 }),
                          transformOrigin: alignRight ? 'top right' : 'top left',
                        }
                      : {
                          top: `${Math.round(8 * invScale)}px`,
                          ...(alignRight ? { right: `${Math.round(8 * invScale)}px` } : { left: `${Math.round(8 * invScale)}px` }),
                          transformOrigin: alignRight ? 'top right' : 'top left',
                        };

                    return (
                      <div
                        key={u.id}
                        className={`overlay-preview-url-box ${isSelected ? 'selected' : ''} ${isDragging ? 'dragging' : ''}`}
                        onPointerDown={(e) => handleBoxPointerDown(e, u, 'move')}
                        onPointerMove={handleBoxPointerMove}
                        onPointerUp={handleBoxPointerEnd}
                        onPointerCancel={handleBoxPointerEnd}
                        style={{
                          left: `${geo.left}px`,
                          top: `${geo.top}px`,
                          width: `${minTouchWidth}px`,
                          height: `${minTouchHeight}px`,
                          borderWidth: `${borderPx}px`,
                          borderStyle: isDragging ? 'solid' : 'dashed',
                          borderColor: color,
                          backgroundColor: isDragging
                            ? `${color}2b`
                            : isSelected
                            ? `${color}16`
                            : `${color}0a`,
                          boxShadow: isSelected
                            ? `0 0 0 ${Math.max(1, Math.round(invScale))}px rgba(2,6,23,0.72)`
                            : undefined,
                          cursor: editable ? (isDragging ? 'grabbing' : 'grab') : 'pointer',
                          zIndex: isDragging ? 50 : isSelected ? 40 : 10 + index,
                        }}
                      >
                        <div
                          className={`overlay-preview-url-tag ${isCompactViewport ? 'compact' : ''}`}
                          style={{
                            transform: `scale(${invScale})`,
                            ...tagPosStyle,
                            backgroundColor: 'rgba(15, 23, 42, 0.94)',
                            borderColor: color,
                          }}
                        >
                          <span
                            className="overlay-preview-url-dot"
                            style={{ backgroundColor: color }}
                          />
                          {isCompactViewport ? (
                            <span>
                              <strong>#{index + 1}</strong> · {Math.round((u.scale ?? 1) * 100)}%
                            </span>
                          ) : (
                            <>
                              <strong>#{index + 1} {u.label}</strong>
                              <span className="overlay-preview-url-tag-meta">
                                {isText
                                  ? `LINK · ${Math.round((u.scale ?? 1) * 100)}%`
                                  : `${geo.baseWidth}×${geo.baseHeight} · ${Math.round((u.scale ?? 1) * 100)}%`}
                              </span>
                            </>
                          )}
                        </div>

                        {editable && (
                          <button
                            type="button"
                            aria-label={`Resize ${u.label}`}
                            title="Drag corner to resize"
                            className="overlay-preview-resize-handle"
                            onPointerDown={(e) => handleBoxPointerDown(e, u, 'resize')}
                            onPointerMove={handleBoxPointerMove}
                            onPointerUp={handleBoxPointerEnd}
                            onPointerCancel={handleBoxPointerEnd}
                            style={{
                              width: `${gripSize}px`,
                              height: `${gripSize}px`,
                              borderRadius: `${Math.round(5 * invScale)}px`,
                              borderWidth: `${Math.max(1.5, Math.round(1.5 * invScale))}px`,
                              borderColor: '#ffffff',
                              backgroundColor: color,
                              cursor: isText ? 'nesw-resize' : 'nwse-resize',
                              right: `${gripInset}px`,
                              ...(isText
                                ? { top: `${gripInset}px` }
                                : { bottom: `${gripInset}px` }),
                            }}
                          >
                            <svg
                              viewBox="0 0 16 16"
                              fill="none"
                              aria-hidden="true"
                              style={{
                                width: '72%',
                                height: '72%',
                                transform: isText ? 'rotate(-90deg)' : undefined,
                              }}
                            >
                              <path
                                d="M5 11L11 5M11 5H6.5M11 5V9.5"
                                stroke="#ffffff"
                                strokeWidth="2.2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                              <path
                                d="M5 11H9.5M5 11V6.5"
                                stroke="#ffffff"
                                strokeWidth="2.2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {(showUrlBoxes && activeUrls.length > 0 && onUpdateUrls) ? (
          <div className="overlay-preview-hint">
            ✋ <strong>Drag box</strong> to move · ↘️ <strong>Corner</strong> to resize · 🤏 <strong>Pinch or 🔍+</strong> to zoom cleanly
            {isPortrait && stageSize.width <= 768 ? ' · Landscape gives full width' : ''}
          </div>
        ) : (
          isPortrait && stageSize.width <= 768 && (
            <div className="overlay-preview-hint">
              🤏 Pinch or use <strong>🔍 + / −</strong> to zoom · Turn sideways for full-screen landscape preview
            </div>
          )
        )}
      </div>
    </div>,
    document.body
  );
}

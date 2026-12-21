'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

type PreviewBackdrop = 'irl' | 'black' | 'checker';
type PreviewDataMode = 'live' | 'sample';

export function OverlayPreviewModal({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [backdrop, setBackdrop] = useState<PreviewBackdrop>('irl');
  const [dataMode, setDataMode] = useState<PreviewDataMode>('live');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 960,
    height: 540,
  });

  useEffect(() => {
    if (!isOpen) return;

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;

    const measure = () => {
      const el = stageRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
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

  if (!isOpen || typeof document === 'undefined') return null;

  const isPortrait = stageSize.height > stageSize.width;
  const padX = stageSize.width < 640 ? 8 : 20;
  const padY = stageSize.height < 480 ? 6 : 16;
  const availW = Math.max(200, stageSize.width - padX * 2);
  const availH = Math.max(120, stageSize.height - padY * 2);
  const scale = Math.min(availW / 1920, availH / 1080);
  const scaledWidth = Math.round(1920 * scale);
  const scaledHeight = Math.round(1080 * scale);

  const iframeSrc = `/overlay?preview=1${dataMode === 'sample' ? '&demo=1' : ''}&t=${reloadNonce}`;
  const externalHref = `/overlay?preview=1${dataMode === 'sample' ? '&demo=1' : ''}`;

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

        <div className="overlay-preview-stage" ref={stageRef}>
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
                transform: `scale(${scale})`,
                transformOrigin: 'top left',
              }}
            />
          </div>
        </div>

        {isPortrait && stageSize.width <= 768 && (
          <div className="overlay-preview-hint">
            📱 Tip: Turn your phone horizontal for full-screen landscape view — toggle <strong>✨ Sample</strong> if your stream rig is offline.
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

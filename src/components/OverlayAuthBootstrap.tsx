'use client';

const OVERLAY_KEY_STORAGE = '__overlay_access_key';

declare global {
  interface Window {
    __overlayFetchWrapped?: boolean;
  }
}

function initOverlayKeyFetchInterceptor() {
  if (typeof window === 'undefined' || window.__overlayFetchWrapped) return;

  try {
    const params = new URLSearchParams(window.location.search);
    const urlKey = (params.get('key') || '').trim();
    if (urlKey) {
      sessionStorage.setItem(OVERLAY_KEY_STORAGE, urlKey);
    }
  } catch {
    // ignore storage errors
  }

  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const key =
        new URLSearchParams(window.location.search).get('key')?.trim() ||
        sessionStorage.getItem(OVERLAY_KEY_STORAGE) ||
        '';

      if (key) {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const resolved = new URL(rawUrl, window.location.origin);
        if (resolved.origin === window.location.origin && resolved.pathname.startsWith('/api/')) {
          const headers = new Headers(
            init?.headers || (input instanceof Request ? input.headers : undefined)
          );
          if (!headers.has('X-Overlay-Key')) {
            headers.set('X-Overlay-Key', key);
          }
          return originalFetch(input, { ...init, headers });
        }
      }
    } catch {
      // fall through to original fetch
    }
    return originalFetch(input, init);
  };

  window.__overlayFetchWrapped = true;
}

export default function OverlayAuthBootstrap() {
  // Run synchronously on the client before child useEffect hooks fire initial /api/* fetches
  initOverlayKeyFetchInterceptor();
  return null;
}

import type { UrlItem } from '@/types/settings';

export type UrlResolution = NonNullable<UrlItem['resolution']>;

export const URL_RESOLUTION_OPTIONS: {
  value: UrlResolution;
  label: string;
  shortLabel: string;
  width: number;
  height: number;
}[] = [
  { value: '1080p', label: '1080p (1920×1080)', shortLabel: '1080p', width: 1920, height: 1080 },
  { value: '720p', label: '720p (1280×720)', shortLabel: '720p', width: 1280, height: 720 },
  { value: '800x600', label: '800×600', shortLabel: '800×600', width: 800, height: 600 },
  { value: 'square', label: 'Square (500×500)', shortLabel: '500×500', width: 500, height: 500 },
  { value: 'vertical', label: 'Vertical (540×960)', shortLabel: '540×960', width: 540, height: 960 },
];

const RESOLUTION_MAP = new Map<UrlResolution, { width: number; height: number }>(
  URL_RESOLUTION_OPTIONS.map((opt) => [opt.value, { width: opt.width, height: opt.height }])
);

export function isValidUrlResolution(val: unknown): val is UrlResolution {
  return typeof val === 'string' && RESOLUTION_MAP.has(val as UrlResolution);
}

export function getUrlDimensions(resolution?: UrlItem['resolution']): { width: number; height: number } {
  if (resolution && RESOLUTION_MAP.has(resolution)) {
    return RESOLUTION_MAP.get(resolution)!;
  }
  return { width: 1920, height: 1080 };
}

const UNSAFE_SCHEME_RE = /^\s*(javascript|vbscript|data|file):/i;

export function isSafeCustomUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (UNSAFE_SCHEME_RE.test(trimmed)) return false;
  if (trimmed.startsWith('/')) return true;

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function shouldSuggestEmbedType(rawUrl: string): boolean {
  const lower = rawUrl.toLowerCase();
  return (
    lower.includes('widget') ||
    lower.includes('overlay') ||
    lower.includes('alert') ||
    lower.includes('embed') ||
    lower.includes('streamelements') ||
    lower.includes('streamlabs') ||
    lower.includes('pulsoid')
  );
}

export function normalizeCustomUrl(
  rawUrl: string,
  currentType: 'text' | 'embed' = 'text'
): { url: string; type: 'text' | 'embed'; isSafe: boolean } {
  const trimmed = rawUrl.trim();
  if (!trimmed || !isSafeCustomUrl(trimmed)) {
    return { url: trimmed, type: currentType, isSafe: false };
  }

  let finalUrl = trimmed;
  if (!/^https?:\/\//i.test(finalUrl) && !finalUrl.startsWith('/')) {
    finalUrl = `https://${finalUrl}`;
  }

  let nextType = currentType;

  // Auto-convert YouTube watch / youtu.be / shorts / live URLs to embeddable URLs
  try {
    const parsed = new URL(finalUrl);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
    let ytId: string | null = null;

    if (host === 'youtu.be') {
      ytId = parsed.pathname.split('/').filter(Boolean)[0] || null;
    } else if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (parsed.pathname === '/watch') {
        ytId = parsed.searchParams.get('v');
      } else if (parsed.pathname.startsWith('/shorts/')) {
        ytId = parsed.pathname.split('/')[2] || null;
      } else if (parsed.pathname.startsWith('/live/')) {
        ytId = parsed.pathname.split('/')[2] || null;
      }
    }

    if (ytId && /^[\w-]{6,}$/.test(ytId) && !parsed.pathname.includes('/embed/')) {
      finalUrl = `https://www.youtube.com/embed/${ytId}?autoplay=1`;
      nextType = 'embed';
    }
  } catch {
    // Preserve normalized URL on parse edge-cases
  }

  return { url: finalUrl, type: nextType, isSafe: true };
}

export function prepareEmbedIframeUrl(rawUrl: string, parentHostname?: string): string {
  const trimmed = rawUrl.trim();
  if (!isSafeCustomUrl(trimmed)) return '';
  if (trimmed.startsWith('/')) return trimmed;

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.replace(/^www\./, '').toLowerCase();

    const isTwitchEmbedHost =
      host === 'player.twitch.tv' ||
      host === 'clips.twitch.tv' ||
      (host === 'twitch.tv' && parsed.pathname.includes('/embed'));

    if (isTwitchEmbedHost && parentHostname && parentHostname !== '') {
      const existingParents = parsed.searchParams.getAll('parent').map((p) => p.toLowerCase());
      if (!existingParents.includes(parentHostname.toLowerCase())) {
        parsed.searchParams.append('parent', parentHostname);
      }
      return parsed.toString();
    }

    return parsed.toString();
  } catch {
    return candidate;
  }
}

export function clampUrlScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.round(Math.min(2.5, Math.max(0.1, scale)) * 100) / 100;
}

export function clampUrlOffset(offset: number): number {
  if (!Number.isFinite(offset)) return 0;
  return Math.round(Math.min(3000, Math.max(-3000, offset)));
}

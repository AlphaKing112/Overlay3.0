import crypto from 'crypto';
import { kv } from '@vercel/kv';
import { OverlayLogger } from '@/lib/logger';
import { API_KEYS } from '@/utils/overlay-constants';
import { OverlaySettings } from '@/types/settings';
import {
  formatYoutubeTitleFromTwitch,
  sanitizeYoutubeDescription,
  sanitizeYoutubeTitle,
} from '@/lib/youtube-title-transform';
import { loadLatestOverlaySettings, patchLatestOverlaySettings } from '@/lib/server-settings-store';
export { sanitizeYoutubeTitle, sanitizeYoutubeDescription, formatYoutubeTitleFromTwitch };

const YOUTUBE_SECRETS_KV_KEY = 'youtube_oauth_secrets';

export interface YoutubeOAuthSecrets {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  accessToken?: string;
  accessTokenExpiresAt?: number;
  channelId?: string;
  channelTitle?: string;
  updatedAt?: number;
}

export interface YoutubeLiveDetectorStatus {
  connected: boolean;
  isLive: boolean;
  isStartingOrTesting: boolean;
  lifeCycleStatus: 'live' | 'liveStarting' | 'testing' | 'testStarting' | 'ready' | 'created' | 'offline';
  broadcastId?: string;
  title?: string;
  privacyStatus?: string;
  concurrentViewers?: number | null;
  actualStartTime?: string | null;
  watchUrl?: string;
  studioUrl?: string;
  checkedAt: number;
  cached?: boolean;
}

export interface YoutubeStreamKeyItem {
  id: string;
  title: string;
  isReusable: boolean;
  resolution?: string;
  frameRate?: string;
  streamNameMasked?: string;
}

export interface YoutubeScheduledBroadcastResult {
  success: boolean;
  broadcastId?: string;
  title?: string;
  streamId?: string;
  streamTitle?: string;
  privacyStatus?: string;
  lifeCycleStatus?: string;
  watchUrl?: string;
  studioUrl?: string;
  alreadyScheduled?: boolean;
  stillLive?: boolean;
  noStreamKey?: boolean;
  message?: string;
  error?: string;
}

declare global {
  var __cachedYoutubeOAuthSecrets: YoutubeOAuthSecrets | undefined;
  var __cachedYoutubeLiveDetector: { data: YoutubeLiveDetectorStatus; expiresAt: number } | undefined;
  var __inFlightYoutubeAutoSchedule: Set<string> | undefined;
  var __inFlightYoutubeScheduleCreate: Promise<YoutubeScheduledBroadcastResult> | undefined;
  var __recentYoutubeScheduledBroadcast: { result: YoutubeScheduledBroadcastResult; createdAt: number } | undefined;
  var __inFlightYoutubeAutoEnd: Promise<{
    success: boolean;
    ended?: boolean;
    broadcastId?: string;
    message?: string;
    scheduled?: YoutubeScheduledBroadcastResult | null;
    skipped?: boolean;
    reason?: string;
    error?: string;
  }> | undefined;
}

export function invalidateYoutubeLiveDetectorCache(): void {
  if (typeof globalThis !== 'undefined') {
    globalThis.__cachedYoutubeLiveDetector = undefined;
  }
}

function getStateSigningSecret(): string {
  const secret = (
    process.env.SESSION_SECRET ||
    process.env.API_SECRET ||
    process.env.ADMIN_SECRET ||
    process.env.ADMIN_PASSWORD ||
    ''
  ).trim();
  if (!secret) {
    throw new Error('Server signing secret (ADMIN_PASSWORD / SESSION_SECRET) is not configured');
  }
  return secret;
}

export async function loadYoutubeSecrets(): Promise<YoutubeOAuthSecrets> {
  let stored: YoutubeOAuthSecrets | null = null;
  try {
    const kvData = await kv.get<YoutubeOAuthSecrets>(YOUTUBE_SECRETS_KV_KEY);
    if (kvData && typeof kvData === 'object') {
      stored = kvData;
      if (typeof globalThis !== 'undefined') {
        globalThis.__cachedYoutubeOAuthSecrets = kvData;
      }
    }
  } catch (err) {
    OverlayLogger.warn('[YouTubeOAuth] Failed to read secrets from KV:', err);
  }

  if (!stored && typeof globalThis !== 'undefined' && globalThis.__cachedYoutubeOAuthSecrets) {
    stored = globalThis.__cachedYoutubeOAuthSecrets;
  }

  return {
    ...(stored || {}),
    clientId: (stored?.clientId || process.env.YOUTUBE_CLIENT_ID || '').trim(),
    clientSecret: (stored?.clientSecret || process.env.YOUTUBE_CLIENT_SECRET || '').trim(),
  };
}

export async function saveYoutubeSecrets(patch: Partial<YoutubeOAuthSecrets>): Promise<YoutubeOAuthSecrets> {
  const existing = await loadYoutubeSecrets();
  const next: YoutubeOAuthSecrets = {
    ...existing,
    ...patch,
    updatedAt: Date.now(),
  };
  if (typeof globalThis !== 'undefined') {
    globalThis.__cachedYoutubeOAuthSecrets = next;
  }
  try {
    await kv.set(YOUTUBE_SECRETS_KV_KEY, next);
  } catch (err) {
    OverlayLogger.warn('[YouTubeOAuth] Failed to persist secrets to KV:', err);
  }
  return next;
}

export function createSignedOAuthState(payload: { nonce: string; returnTo: string; ts: number }): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getStateSigningSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySignedOAuthState(
  token: string,
  expectedNonce: string
): { valid: boolean; returnTo: string } {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return { valid: false, returnTo: '/settings' };
    const [encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', getStateSigningSecret())
      .update(encoded)
      .digest('base64url');

    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { valid: false, returnTo: '/settings' };
    }

    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      nonce?: string;
      returnTo?: string;
      ts?: number;
    };
    if (!decoded.nonce || decoded.nonce !== expectedNonce) {
      return { valid: false, returnTo: '/settings' };
    }
    if (!decoded.ts || Date.now() - decoded.ts > 15 * 60 * 1000) {
      return { valid: false, returnTo: '/settings' };
    }

    const safeReturnTo =
      typeof decoded.returnTo === 'string' && decoded.returnTo.startsWith('/') && !decoded.returnTo.startsWith('//')
        ? decoded.returnTo
        : '/settings';
    return { valid: true, returnTo: safeReturnTo };
  } catch {
    return { valid: false, returnTo: '/settings' };
  }
}

export async function getValidYoutubeAccessToken(): Promise<{
  accessToken: string;
  secrets: YoutubeOAuthSecrets;
} | { error: string; invalidGrant?: boolean }> {
  const secrets = await loadYoutubeSecrets();
  if (!secrets.clientId || !secrets.clientSecret) {
    return { error: 'Google OAuth Client ID and Client Secret are not configured yet.' };
  }
  if (!secrets.refreshToken && !secrets.accessToken) {
    return { error: 'YouTube account is not connected yet.' };
  }

  if (
    secrets.accessToken &&
    typeof secrets.accessTokenExpiresAt === 'number' &&
    secrets.accessTokenExpiresAt > Date.now() + 60_000
  ) {
    return { accessToken: secrets.accessToken, secrets };
  }

  if (!secrets.refreshToken) {
    return { error: 'YouTube session expired. Please reconnect your YouTube account.', invalidGrant: true };
  }

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: secrets.clientId,
      client_secret: secrets.clientSecret,
      refresh_token: secrets.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
    cache: 'no-store',
  });

  const tokenData = await tokenRes.json().catch(() => ({} as Record<string, unknown>));
  if (!tokenRes.ok || typeof tokenData.access_token !== 'string') {
    const errCode = String(tokenData.error || '');
    const errDesc = String(tokenData.error_description || errCode || `HTTP ${tokenRes.status}`);
    const invalidGrant = errCode === 'invalid_grant';
    return {
      error: invalidGrant
        ? 'YouTube token expired or revoked (if Google app is in Testing mode, publish it to Production and reconnect).'
        : `Failed to refresh YouTube token: ${errDesc}`,
      invalidGrant,
    };
  }

  const expiresInSec = typeof tokenData.expires_in === 'number' ? tokenData.expires_in : 3600;
  const updatedSecrets = await saveYoutubeSecrets({
    accessToken: tokenData.access_token,
    accessTokenExpiresAt: Date.now() + expiresInSec * 1000,
    ...(typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
      ? { refreshToken: tokenData.refresh_token }
      : {}),
  });

  return { accessToken: tokenData.access_token, secrets: updatedSecrets };
}

export async function fetchYoutubeChannelInfo(accessToken: string): Promise<{
  channelId: string;
  channelTitle: string;
} | null> {
  const res = await fetch(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const first = Array.isArray(data?.items) ? data.items[0] : null;
  if (!first) return null;
  return {
    channelId: String(first.id || ''),
    channelTitle: String(first.snippet?.title || 'YouTube Channel'),
  };
}

export interface YoutubeBroadcastItem {
  id: string;
  snippet?: {
    title?: string;
    description?: string;
    scheduledStartTime?: string;
  };
  status?: {
    lifeCycleStatus?: string;
    privacyStatus?: string;
  };
}

const BROADCAST_PRIORITY: Record<string, number> = {
  live: 6,
  liveStarting: 5,
  testing: 4,
  testStarting: 3,
  ready: 2,
  created: 1,
};

function pickBestBroadcastCandidate(items: YoutubeBroadcastItem[]): YoutubeBroadcastItem | null {
  const seen = new Map<string, YoutubeBroadcastItem>();
  for (const item of items) {
    if (!item?.id) continue;
    const life = item.status?.lifeCycleStatus || '';
    if (!(life in BROADCAST_PRIORITY)) continue;
    if (!seen.has(item.id)) {
      seen.set(item.id, item);
    }
  }

  const candidates = Array.from(seen.values()).sort((a, b) => {
    const pDiff =
      (BROADCAST_PRIORITY[b.status?.lifeCycleStatus || ''] || 0) -
      (BROADCAST_PRIORITY[a.status?.lifeCycleStatus || ''] || 0);
    if (pDiff !== 0) return pDiff;
    const aTime = Date.parse(a.snippet?.scheduledStartTime || '') || 0;
    const bTime = Date.parse(b.snippet?.scheduledStartTime || '') || 0;
    return bTime - aTime;
  });

  return candidates[0] || null;
}

export async function findActiveOrUpcomingYoutubeBroadcast(
  accessToken: string
): Promise<{ broadcast: YoutubeBroadcastItem | null; error?: string }> {
  // Query active + upcoming explicitly so completed historical broadcasts never crowd out an existing schedule
  const [activeRes, upcomingRes] = await Promise.all([
    fetch('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&broadcastStatus=active&maxResults=25', {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }),
    fetch('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&broadcastStatus=upcoming&maxResults=25', {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }),
  ]);

  if (activeRes.ok && upcomingRes.ok) {
    const [activeData, upcomingData] = await Promise.all([
      activeRes.json().catch(() => ({} as Record<string, unknown>)),
      upcomingRes.json().catch(() => ({} as Record<string, unknown>)),
    ]);
    const combined: YoutubeBroadcastItem[] = [
      ...(Array.isArray((activeData as { items?: unknown[] })?.items)
        ? ((activeData as { items: YoutubeBroadcastItem[] }).items)
        : []),
      ...(Array.isArray((upcomingData as { items?: unknown[] })?.items)
        ? ((upcomingData as { items: YoutubeBroadcastItem[] }).items)
        : []),
    ];
    return { broadcast: pickBestBroadcastCandidate(combined) };
  }

  // Fallback to mine=true if a channel returns an unexpected error on broadcastStatus queries
  const res = await fetch(
    'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&mine=true&maxResults=50',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );

  const data = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok) {
    const apiErr = (data as { error?: { message?: string } })?.error?.message || `HTTP ${res.status}`;
    return { broadcast: null, error: apiErr };
  }

  const items = Array.isArray(data?.items) ? (data.items as YoutubeBroadcastItem[]) : [];
  return { broadcast: pickBestBroadcastCandidate(items) };
}

export async function updateYoutubeBroadcastTitle(
  accessToken: string,
  broadcast: YoutubeBroadcastItem,
  sanitizedTitle: string
): Promise<{ success: boolean; error?: string; quotaSkipped?: boolean }> {
  if ((broadcast.snippet?.title || '').trim() === sanitizedTitle) {
    return { success: true, quotaSkipped: true };
  }

  // 1. Fetch underlying video snippet so description, categoryId, tags, and language remain intact
  const videoGetRes = await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=id,snippet&id=${encodeURIComponent(broadcast.id)}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );

  if (videoGetRes.ok) {
    const videoJson = await videoGetRes.json().catch(() => null);
    const videoItem = Array.isArray(videoJson?.items) ? videoJson.items[0] : null;
    if (videoItem?.snippet) {
      const existingSnippet = videoItem.snippet as Record<string, unknown>;
      if (String(existingSnippet.title || '').trim() === sanitizedTitle) {
        return { success: true, quotaSkipped: true };
      }

      const nextSnippet: Record<string, unknown> = {
        title: sanitizedTitle,
        categoryId: typeof existingSnippet.categoryId === 'string' && existingSnippet.categoryId ? existingSnippet.categoryId : '20',
      };
      if (typeof existingSnippet.description === 'string') {
        nextSnippet.description = existingSnippet.description;
      }
      if (Array.isArray(existingSnippet.tags)) {
        nextSnippet.tags = existingSnippet.tags;
      }
      if (typeof existingSnippet.defaultLanguage === 'string' && existingSnippet.defaultLanguage) {
        nextSnippet.defaultLanguage = existingSnippet.defaultLanguage;
      }
      if (typeof existingSnippet.defaultAudioLanguage === 'string' && existingSnippet.defaultAudioLanguage) {
        nextSnippet.defaultAudioLanguage = existingSnippet.defaultAudioLanguage;
      }

      const videoUpdateRes = await fetch(
        'https://www.googleapis.com/youtube/v3/videos?part=snippet',
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            id: broadcast.id,
            snippet: nextSnippet,
          }),
          cache: 'no-store',
        }
      );

      if (videoUpdateRes.ok) {
        return { success: true };
      }

      const errBody = await videoUpdateRes.json().catch(() => ({} as Record<string, unknown>));
      const msg = (errBody as { error?: { message?: string } })?.error?.message;
      OverlayLogger.warn('[YouTubeSync] videos.update failed, attempting liveBroadcasts.update fallback:', msg);
    }
  }

  // 2. Fallback to liveBroadcasts.update when scheduledStartTime is available
  if (broadcast.snippet?.scheduledStartTime) {
    const lbRes = await fetch(
      'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet',
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: broadcast.id,
          snippet: {
            title: sanitizedTitle,
            scheduledStartTime: broadcast.snippet.scheduledStartTime,
          },
        }),
        cache: 'no-store',
      }
    );

    if (lbRes.ok) {
      return { success: true };
    }
    const errBody = await lbRes.json().catch(() => ({} as Record<string, unknown>));
    const msg = (errBody as { error?: { message?: string } })?.error?.message || `HTTP ${lbRes.status}`;
    return { success: false, error: msg };
  }

  return { success: false, error: 'Failed to update YouTube broadcast snippet.' };
}

export interface YoutubeBroadcastUpdateResult {
  success: boolean;
  updated?: boolean;
  quotaSkipped?: boolean;
  noBroadcast?: boolean;
  broadcastId?: string;
  title?: string;
  lifeCycleStatus?: string;
  privacyStatus?: 'public' | 'unlisted' | 'private';
  latencyPreference?: 'normal' | 'low' | 'ultraLow';
  updatedFields?: string[];
  skippedFields?: string[];
  message?: string;
  error?: string;
}

const PRIVACY_LABELS: Record<'public' | 'unlisted' | 'private', string> = {
  public: 'Public',
  unlisted: 'Unlisted',
  private: 'Private',
};

const LATENCY_LABELS: Record<'normal' | 'low' | 'ultraLow', string> = {
  normal: 'Normal latency',
  low: 'Low latency',
  ultraLow: 'Ultra-low latency',
};

/**
 * Update privacy, description, and/or latency on an existing upcoming (scheduled) or active (live)
 * YouTube broadcast. Latency can only be updated on upcoming (ready/created) broadcasts.
 */
export async function updateExistingYoutubeBroadcastSettings(
  accessToken: string,
  options: {
    privacyStatus?: 'public' | 'unlisted' | 'private';
    description?: string;
    latencyPreference?: 'normal' | 'low' | 'ultraLow';
    preferredBroadcastId?: string;
  }
): Promise<YoutubeBroadcastUpdateResult> {
  const { broadcast: found, error: lookupError } = await findActiveOrUpcomingYoutubeBroadcast(accessToken);
  if (lookupError) {
    return { success: false, error: lookupError };
  }

  let broadcast = found;
  if (!broadcast && options.preferredBroadcastId) {
    const directRes = await fetch(
      `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status,contentDetails&id=${encodeURIComponent(options.preferredBroadcastId)}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }
    );
    if (directRes.ok) {
      const directData = await directRes.json().catch(() => null);
      const item = Array.isArray(directData?.items) ? (directData.items[0] as YoutubeBroadcastItem | undefined) : undefined;
      const life = item?.status?.lifeCycleStatus || '';
      if (item?.id && life in BROADCAST_PRIORITY) {
        broadcast = item;
      }
    }
  }

  if (!broadcast) {
    return {
      success: true,
      updated: false,
      noBroadcast: true,
      message: 'Saved for next scheduled stream (no upcoming or live YouTube broadcast exists right now).',
    };
  }

  const life = broadcast.status?.lifeCycleStatus || 'ready';
  const isScheduledOnly = life === 'ready' || life === 'created';
  const broadcastLabel = isScheduledOnly ? 'scheduled YouTube stream' : 'live YouTube stream';
  const updatedFields: string[] = [];
  const skippedFields: string[] = [];
  let effectivePrivacy = broadcast.status?.privacyStatus as 'public' | 'unlisted' | 'private' | undefined;
  let effectiveLatency: 'normal' | 'low' | 'ultraLow' | undefined;

  const wantsPrivacy = options.privacyStatus !== undefined;
  const wantsDescription = options.description !== undefined;
  const wantsLatency = options.latencyPreference !== undefined;
  const safeDescription = wantsDescription ? sanitizeYoutubeDescription(options.description || '') : undefined;

  // 1. Update privacy and/or description via videos.update (preserves title, category, tags, etc.)
  if (wantsPrivacy || wantsDescription) {
    const videoGetRes = await fetch(
      `https://www.googleapis.com/youtube/v3/videos?part=id,snippet,status&id=${encodeURIComponent(broadcast.id)}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }
    );

    const videoJson = videoGetRes.ok ? await videoGetRes.json().catch(() => null) : null;
    const videoItem = Array.isArray(videoJson?.items) ? videoJson.items[0] : null;
    const existingSnippet = (videoItem?.snippet || {}) as Record<string, unknown>;
    const existingStatus = (videoItem?.status || {}) as Record<string, unknown>;

    const currentPrivacy =
      typeof existingStatus.privacyStatus === 'string'
        ? existingStatus.privacyStatus
        : broadcast.status?.privacyStatus;
    const currentDescription = sanitizeYoutubeDescription(
      typeof existingSnippet.description === 'string' ? existingSnippet.description : ''
    );

    const privacyNeedsUpdate = wantsPrivacy && currentPrivacy !== options.privacyStatus;
    const descriptionNeedsUpdate = wantsDescription && currentDescription !== safeDescription;

    if (privacyNeedsUpdate || descriptionNeedsUpdate) {
      let videoUpdateSucceeded = false;

      if (videoItem) {
        const parts: string[] = [];
        const payload: Record<string, unknown> = { id: broadcast.id };

        if (descriptionNeedsUpdate) {
          parts.push('snippet');
          const nextSnippet: Record<string, unknown> = {
            title:
              (typeof existingSnippet.title === 'string' && existingSnippet.title.trim()) ||
              broadcast.snippet?.title ||
              'YouTube Live Stream',
            categoryId:
              typeof existingSnippet.categoryId === 'string' && existingSnippet.categoryId
                ? existingSnippet.categoryId
                : '20',
            description: safeDescription || '',
          };
          if (Array.isArray(existingSnippet.tags)) nextSnippet.tags = existingSnippet.tags;
          if (typeof existingSnippet.defaultLanguage === 'string' && existingSnippet.defaultLanguage) {
            nextSnippet.defaultLanguage = existingSnippet.defaultLanguage;
          }
          if (typeof existingSnippet.defaultAudioLanguage === 'string' && existingSnippet.defaultAudioLanguage) {
            nextSnippet.defaultAudioLanguage = existingSnippet.defaultAudioLanguage;
          }
          payload.snippet = nextSnippet;
        }

        if (privacyNeedsUpdate) {
          parts.push('status');
          const nextStatus: Record<string, unknown> = {
            privacyStatus: options.privacyStatus,
          };
          if (typeof existingStatus.embeddable === 'boolean') nextStatus.embeddable = existingStatus.embeddable;
          if (typeof existingStatus.license === 'string') nextStatus.license = existingStatus.license;
          if (typeof existingStatus.publicStatsViewable === 'boolean') {
            nextStatus.publicStatsViewable = existingStatus.publicStatsViewable;
          }
          if (typeof existingStatus.selfDeclaredMadeForKids === 'boolean') {
            nextStatus.selfDeclaredMadeForKids = existingStatus.selfDeclaredMadeForKids;
          }
          payload.status = nextStatus;
        }

        const videoUpdateRes = await fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=${encodeURIComponent(parts.join(','))}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            cache: 'no-store',
          }
        );

        if (videoUpdateRes.ok) {
          videoUpdateSucceeded = true;
          if (privacyNeedsUpdate && options.privacyStatus) {
            effectivePrivacy = options.privacyStatus;
            updatedFields.push(`privacy → ${PRIVACY_LABELS[options.privacyStatus]}`);
          }
          if (descriptionNeedsUpdate) {
            updatedFields.push('description');
          }
        } else {
          const errBody = await videoUpdateRes.json().catch(() => ({} as Record<string, unknown>));
          const msg = (errBody as { error?: { message?: string } })?.error?.message || `HTTP ${videoUpdateRes.status}`;
          OverlayLogger.warn('[YouTubeUpdate] videos.update failed, attempting liveBroadcasts.update fallback:', msg);
        }
      }

      // Fallback to liveBroadcasts.update if videos.update did not succeed
      if (!videoUpdateSucceeded) {
        if (privacyNeedsUpdate && options.privacyStatus) {
          const lbStatusRes = await fetch(
            'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=status',
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                id: broadcast.id,
                status: {
                  privacyStatus: options.privacyStatus,
                  ...(typeof existingStatus.selfDeclaredMadeForKids === 'boolean'
                    ? { selfDeclaredMadeForKids: existingStatus.selfDeclaredMadeForKids }
                    : {}),
                },
              }),
              cache: 'no-store',
            }
          );
          if (!lbStatusRes.ok) {
            const errBody = await lbStatusRes.json().catch(() => ({} as Record<string, unknown>));
            const msg = (errBody as { error?: { message?: string } })?.error?.message || `HTTP ${lbStatusRes.status}`;
            return { success: false, broadcastId: broadcast.id, lifeCycleStatus: life, error: `Could not update YouTube privacy: ${msg}` };
          }
          effectivePrivacy = options.privacyStatus;
          updatedFields.push(`privacy → ${PRIVACY_LABELS[options.privacyStatus]}`);
        }

        if (descriptionNeedsUpdate) {
          if (!broadcast.snippet?.scheduledStartTime) {
            return {
              success: false,
              broadcastId: broadcast.id,
              lifeCycleStatus: life,
              error: 'Could not update YouTube description on this broadcast.',
            };
          }
          const lbSnippetRes = await fetch(
            'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet',
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                id: broadcast.id,
                snippet: {
                  title: broadcast.snippet?.title || 'YouTube Live Stream',
                  description: safeDescription || '',
                  scheduledStartTime: broadcast.snippet.scheduledStartTime,
                },
              }),
              cache: 'no-store',
            }
          );
          if (!lbSnippetRes.ok) {
            const errBody = await lbSnippetRes.json().catch(() => ({} as Record<string, unknown>));
            const msg = (errBody as { error?: { message?: string } })?.error?.message || `HTTP ${lbSnippetRes.status}`;
            return { success: false, broadcastId: broadcast.id, lifeCycleStatus: life, error: `Could not update YouTube description: ${msg}` };
          }
          updatedFields.push('description');
        }
      }
    }
  }

  // 2. Update latencyPreference on upcoming (scheduled) broadcasts only
  if (wantsLatency && options.latencyPreference) {
    if (!isScheduledOnly) {
      skippedFields.push('latency (YouTube locks latency once a stream is live — saved for next schedule)');
    } else {
      const lbGetRes = await fetch(
        `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,contentDetails&id=${encodeURIComponent(broadcast.id)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
        }
      );
      if (lbGetRes.ok) {
        const lbJson = await lbGetRes.json().catch(() => null);
        const existingCd = (Array.isArray(lbJson?.items) ? lbJson.items[0]?.contentDetails : null) as Record<string, unknown> | null;
        if (existingCd?.latencyPreference === options.latencyPreference) {
          effectiveLatency = options.latencyPreference;
        } else {
          const nextCd: Record<string, unknown> = {
            latencyPreference: options.latencyPreference,
            enableAutoStart: typeof existingCd?.enableAutoStart === 'boolean' ? existingCd.enableAutoStart : true,
            enableAutoStop: typeof existingCd?.enableAutoStop === 'boolean' ? existingCd.enableAutoStop : true,
            enableDvr: typeof existingCd?.enableDvr === 'boolean' ? existingCd.enableDvr : true,
          };
          if (typeof existingCd?.enableEmbed === 'boolean') nextCd.enableEmbed = existingCd.enableEmbed;
          if (typeof existingCd?.enableContentEncryption === 'boolean') {
            nextCd.enableContentEncryption = existingCd.enableContentEncryption;
          }
          if (typeof existingCd?.recordFromStart === 'boolean') nextCd.recordFromStart = existingCd.recordFromStart;
          if (typeof existingCd?.startWithSlate === 'boolean') nextCd.startWithSlate = existingCd.startWithSlate;
          if (typeof existingCd?.closedCaptionsType === 'string') {
            nextCd.closedCaptionsType = existingCd.closedCaptionsType;
          }
          const existingMonitor = existingCd?.monitorStream as Record<string, unknown> | undefined;
          const monitorEnabled = Boolean(existingMonitor?.enableMonitorStream);
          nextCd.monitorStream = {
            enableMonitorStream: monitorEnabled,
            ...(monitorEnabled && typeof existingMonitor?.broadcastStreamDelayMs === 'number'
              ? { broadcastStreamDelayMs: existingMonitor.broadcastStreamDelayMs }
              : {}),
          };

          const lbUpdateRes = await fetch(
            'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=contentDetails',
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                id: broadcast.id,
                contentDetails: nextCd,
              }),
              cache: 'no-store',
            }
          );

          if (lbUpdateRes.ok) {
            effectiveLatency = options.latencyPreference;
            updatedFields.push(`latency → ${LATENCY_LABELS[options.latencyPreference]}`);
          } else {
            const errBody = await lbUpdateRes.json().catch(() => ({} as Record<string, unknown>));
            const msg = (errBody as { error?: { message?: string } })?.error?.message || `HTTP ${lbUpdateRes.status}`;
            if (!wantsPrivacy && !wantsDescription) {
              return {
                success: false,
                broadcastId: broadcast.id,
                lifeCycleStatus: life,
                error: `Could not update YouTube latency: ${msg}`,
              };
            }
            skippedFields.push(`latency (${msg})`);
          }
        }
      }
    }
  }

  if (updatedFields.length > 0) {
    invalidateYoutubeLiveDetectorCache();
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.__recentYoutubeScheduledBroadcast?.result.broadcastId === broadcast.id &&
      effectivePrivacy
    ) {
      globalThis.__recentYoutubeScheduledBroadcast.result.privacyStatus = effectivePrivacy;
    }
  }

  const icon = wantsPrivacy && !wantsDescription && !wantsLatency
    ? '🔒'
    : wantsLatency && !wantsPrivacy && !wantsDescription
    ? '⚡'
    : '📝';

  const message =
    updatedFields.length > 0
      ? `${icon} Updated existing ${broadcastLabel}: ${updatedFields.join(', ')}${skippedFields.length > 0 ? ` (${skippedFields.join('; ')})` : ''}`
      : skippedFields.length > 0
      ? `ℹ️ Saved for next stream (${skippedFields.join('; ')})`
      : `✅ Existing ${broadcastLabel} already up to date`;

  return {
    success: true,
    updated: updatedFields.length > 0,
    quotaSkipped: updatedFields.length === 0,
    broadcastId: broadcast.id,
    title: broadcast.snippet?.title || '',
    lifeCycleStatus: life,
    privacyStatus: effectivePrivacy,
    latencyPreference: effectiveLatency,
    updatedFields,
    skippedFields,
    message,
  };
}

export async function endYoutubeBroadcast(
  accessToken: string
): Promise<{
  success: boolean;
  broadcastId?: string;
  title?: string;
  lifeCycleStatus?: string;
  noBroadcast?: boolean;
  error?: string;
}> {
  const { broadcast, error: lookupError } = await findActiveOrUpcomingYoutubeBroadcast(accessToken);
  if (lookupError) {
    return { success: false, error: lookupError };
  }
  if (!broadcast) {
    return {
      success: false,
      noBroadcast: true,
      error: 'No active YouTube live stream found right now (it may have already auto-ended).',
    };
  }

  const lifeStatus = broadcast.status?.lifeCycleStatus || '';
  if (lifeStatus === 'ready' || lifeStatus === 'created') {
    return {
      success: false,
      broadcastId: broadcast.id,
      lifeCycleStatus: lifeStatus,
      error: `YouTube stream hasn't gone live yet (status: ${lifeStatus}).`,
    };
  }

  const res = await fetch(
    `https://www.googleapis.com/youtube/v3/liveBroadcasts/transition?broadcastStatus=complete&id=${encodeURIComponent(broadcast.id)}&part=id,snippet,status`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );

  const data = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok) {
    const apiErr = (data as { error?: { message?: string } })?.error?.message || `HTTP ${res.status}`;
    return {
      success: false,
      broadcastId: broadcast.id,
      lifeCycleStatus: lifeStatus,
      error: apiErr,
    };
  }

  const snippetTitle = (data as { snippet?: { title?: string } })?.snippet?.title;
  const nextStatus = (data as { status?: { lifeCycleStatus?: string } })?.status?.lifeCycleStatus;
  invalidateYoutubeLiveDetectorCache();
  return {
    success: true,
    broadcastId: broadcast.id,
    title: String(snippetTitle || broadcast.snippet?.title || 'YouTube Live'),
    lifeCycleStatus: String(nextStatus || 'complete'),
  };
}

export async function fetchYoutubeLiveDetectorStatus(
  accessToken: string,
  options?: { forceRefresh?: boolean }
): Promise<{ status: YoutubeLiveDetectorStatus; error?: string }> {
  const now = Date.now();
  if (
    !options?.forceRefresh &&
    typeof globalThis !== 'undefined' &&
    globalThis.__cachedYoutubeLiveDetector &&
    globalThis.__cachedYoutubeLiveDetector.expiresAt > now
  ) {
    return {
      status: {
        ...globalThis.__cachedYoutubeLiveDetector.data,
        cached: true,
      },
    };
  }

  const { broadcast, error: lookupError } = await findActiveOrUpcomingYoutubeBroadcast(accessToken);
  if (lookupError) {
    return {
      status: {
        connected: true,
        isLive: false,
        isStartingOrTesting: false,
        lifeCycleStatus: 'offline',
        checkedAt: now,
      },
      error: lookupError,
    };
  }

  if (!broadcast) {
    const offlineStatus: YoutubeLiveDetectorStatus = {
      connected: true,
      isLive: false,
      isStartingOrTesting: false,
      lifeCycleStatus: 'offline',
      checkedAt: now,
    };
    if (typeof globalThis !== 'undefined') {
      globalThis.__cachedYoutubeLiveDetector = { data: offlineStatus, expiresAt: now + 45_000 };
    }
    return { status: offlineStatus };
  }

  const rawLife = broadcast.status?.lifeCycleStatus || 'offline';
  const lifeCycleStatus = (
    rawLife === 'live' ||
    rawLife === 'liveStarting' ||
    rawLife === 'testing' ||
    rawLife === 'testStarting' ||
    rawLife === 'ready' ||
    rawLife === 'created'
      ? rawLife
      : 'offline'
  );
  const isLive = lifeCycleStatus === 'live' || lifeCycleStatus === 'liveStarting';
  const isStartingOrTesting = lifeCycleStatus === 'testing' || lifeCycleStatus === 'testStarting';

  let concurrentViewers: number | null = null;
  let actualStartTime: string | null = null;

  if (isLive && broadcast.id) {
    try {
      const vidRes = await fetch(
        `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(broadcast.id)}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          cache: 'no-store',
        }
      );
      if (vidRes.ok) {
        const vidData = await vidRes.json().catch(() => null);
        const details = Array.isArray(vidData?.items) ? vidData.items[0]?.liveStreamingDetails : null;
        if (details) {
          if (details.concurrentViewers !== undefined && details.concurrentViewers !== null) {
            const parsed = Number(details.concurrentViewers);
            if (!Number.isNaN(parsed)) concurrentViewers = parsed;
          }
          if (typeof details.actualStartTime === 'string') {
            actualStartTime = details.actualStartTime;
          }
        }
      }
    } catch {}
  }

  const liveStatus: YoutubeLiveDetectorStatus = {
    connected: true,
    isLive,
    isStartingOrTesting,
    lifeCycleStatus,
    broadcastId: broadcast.id,
    title: broadcast.snippet?.title || '',
    privacyStatus: broadcast.status?.privacyStatus || undefined,
    concurrentViewers,
    actualStartTime,
    watchUrl: broadcast.id ? `https://www.youtube.com/watch?v=${encodeURIComponent(broadcast.id)}` : undefined,
    studioUrl: broadcast.id ? `https://studio.youtube.com/video/${encodeURIComponent(broadcast.id)}/livestreaming` : undefined,
    checkedAt: now,
    cached: false,
  };

  if (typeof globalThis !== 'undefined') {
    // Shorter 20s TTL while transitioning, 45s otherwise to stay light on quota
    const ttlMs = isStartingOrTesting ? 20_000 : 45_000;
    globalThis.__cachedYoutubeLiveDetector = { data: liveStatus, expiresAt: now + ttlMs };
  }

  return { status: liveStatus };
}

export async function fetchAuthoritativeTwitchTitle(
  settings: OverlaySettings
): Promise<{ title: string | null; error?: string }> {
  const token = (settings.twitchToken || '').trim();
  const clientId = (settings.twitchClientId || API_KEYS.TWITCH_CLIENT_ID || '').trim();
  let broadcasterId = (settings.twitchBroadcasterId || '').trim();
  const username = (settings.twitchUsername || '').trim().replace(/^@/, '');

  if (!token || !clientId) {
    return { title: null, error: 'Twitch is not connected yet (click Twitch Login in header).' };
  }

  try {
    if (!broadcasterId && username) {
      const userRes = await fetch(
        `https://api.twitch.tv/helix/users?login=${encodeURIComponent(username)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'Client-Id': clientId,
          },
          cache: 'no-store',
        }
      );
      if (userRes.ok) {
        const userJson = await userRes.json().catch(() => null);
        broadcasterId = String(userJson?.data?.[0]?.id || '');
      }
    }

    if (!broadcasterId) {
      return { title: null, error: 'Missing Twitch Broadcaster ID.' };
    }

    const chRes = await fetch(
      `https://api.twitch.tv/helix/channels?broadcaster_id=${encodeURIComponent(broadcasterId)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Client-Id': clientId,
        },
        cache: 'no-store',
      }
    );

    if (!chRes.ok) {
      return { title: null, error: `Twitch API returned HTTP ${chRes.status}` };
    }

    const chJson = await chRes.json().catch(() => null);
    const channel = chJson?.data?.[0];
    if (!channel || typeof channel.title !== 'string') {
      return { title: null, error: 'Could not read current Twitch channel title.' };
    }
    return { title: channel.title };
  } catch (err) {
    return { title: null, error: err instanceof Error ? err.message : 'Twitch fetch error' };
  }
}

export async function resolveFormattedYoutubeScheduleTitle(
  settings: OverlaySettings
): Promise<string> {
  const twitchRes = await fetchAuthoritativeTwitchTitle(settings);
  if (twitchRes.title) {
    const formatted = formatYoutubeTitleFromTwitch(
      twitchRes.title,
      settings.youtubeTitleReplacements,
      settings.youtubeTitleCaseMode ?? 'title_case',
      { stripMentionsAndCommands: settings.youtubeStripMentionsAndCommands ?? true }
    );
    if (formatted) return formatted;
  }
  const lastTitle = sanitizeYoutubeTitle(settings.youtubeLastSyncedTitle || '');
  if (lastTitle) return lastTitle;
  const fallbackName = (settings.youtubeChannelTitle || settings.twitchUsername || 'Live').trim();
  return sanitizeYoutubeTitle(`${fallbackName} Stream`) || 'YouTube Live Stream';
}

export async function listYoutubeReusableStreams(
  accessToken: string
): Promise<{ streams: YoutubeStreamKeyItem[]; error?: string }> {
  const res = await fetch(
    'https://www.googleapis.com/youtube/v3/liveStreams?part=id,snippet,cdn,contentDetails,status&mine=true&maxResults=25',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );
  const data = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok) {
    const apiErr = (data as { error?: { message?: string } })?.error?.message || `HTTP ${res.status}`;
    return { streams: [], error: apiErr };
  }

  const rawItems = Array.isArray((data as { items?: unknown[] })?.items)
    ? ((data as { items: Record<string, any>[] }).items)
    : [];
  const streams: YoutubeStreamKeyItem[] = rawItems
    .filter((item) => Boolean(item && typeof item.id === 'string'))
    .map((item): YoutubeStreamKeyItem => {
      const streamName = String(item?.cdn?.ingestionInfo?.streamName || '');
      const masked = streamName.length > 4 ? `••••${streamName.slice(-4)}` : streamName ? '••••' : '';
      return {
        id: String(item.id),
        title: String(item?.snippet?.title || 'Untitled Stream Key'),
        isReusable: item?.contentDetails?.isReusable !== false,
        resolution: typeof item?.cdn?.resolution === 'string' ? item.cdn.resolution : undefined,
        frameRate: typeof item?.cdn?.frameRate === 'string' ? item.cdn.frameRate : undefined,
        streamNameMasked: masked || undefined,
      };
    })
    .sort((a: YoutubeStreamKeyItem, b: YoutubeStreamKeyItem) => {
      const aDefault = a.title.toLowerCase().includes('default stream key') ? 1 : 0;
      const bDefault = b.title.toLowerCase().includes('default stream key') ? 1 : 0;
      if (aDefault !== bDefault) return bDefault - aDefault;
      if (a.isReusable !== b.isReusable) return Number(b.isReusable) - Number(a.isReusable);
      return a.title.localeCompare(b.title);
    });

  return { streams };
}

export async function getYoutubeBroadcastStatusById(
  accessToken: string,
  broadcastId: string
): Promise<{ lifeCycleStatus: string | null; title?: string; error?: string }> {
  if (!broadcastId) return { lifeCycleStatus: null };
  const res = await fetch(
    `https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&id=${encodeURIComponent(broadcastId)}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );
  const data = await res.json().catch(() => ({} as Record<string, unknown>));
  if (!res.ok) {
    const apiErr = (data as { error?: { message?: string } })?.error?.message || `HTTP ${res.status}`;
    return { lifeCycleStatus: null, error: apiErr };
  }
  const first = Array.isArray(data?.items) ? data.items[0] : null;
  if (!first) return { lifeCycleStatus: null };
  return {
    lifeCycleStatus: typeof first?.status?.lifeCycleStatus === 'string' ? first.status.lifeCycleStatus : null,
    title: typeof first?.snippet?.title === 'string' ? first.snippet.title : undefined,
  };
}

export async function createAndBindScheduledYoutubeStream(
  accessToken: string,
  options: {
    title: string;
    description?: string;
    privacyStatus?: 'public' | 'unlisted' | 'private';
    latencyPreference?: 'normal' | 'low' | 'ultraLow';
    preferredStreamId?: string;
    skipDuplicateUpcomingCheck?: boolean;
  }
): Promise<YoutubeScheduledBroadcastResult> {
  // Coalesce concurrent schedule creation requests so double-clicks or parallel checks never create duplicates
  if (typeof globalThis !== 'undefined' && globalThis.__inFlightYoutubeScheduleCreate) {
    return globalThis.__inFlightYoutubeScheduleCreate;
  }

  const runCreate = async (): Promise<YoutubeScheduledBroadcastResult> => {
    // Always verify whether an active or upcoming broadcast already exists
    const { broadcast: existing, error: existingErr } = await findActiveOrUpcomingYoutubeBroadcast(accessToken);
    if (existingErr) {
      return { success: false, error: `Could not check existing YouTube broadcasts: ${existingErr}` };
    }
    if (existing) {
      const life = existing.status?.lifeCycleStatus || '';
      const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(existing.id)}`;
      if (life === 'live' || life === 'liveStarting' || life === 'testing' || life === 'testStarting') {
        return {
          success: false,
          stillLive: true,
          broadcastId: existing.id,
          lifeCycleStatus: life,
          error: `An active YouTube broadcast is still ${life} — wait until it ends before scheduling the next one.`,
        };
      }
      if (life === 'ready' || life === 'created') {
        const alreadyResult: YoutubeScheduledBroadcastResult = {
          success: true,
          alreadyScheduled: true,
          broadcastId: existing.id,
          title: existing.snippet?.title || options.title,
          privacyStatus: existing.status?.privacyStatus,
          lifeCycleStatus: life,
          watchUrl,
          studioUrl: `https://studio.youtube.com/video/${encodeURIComponent(existing.id)}/livestreaming`,
          message: `📅 Upcoming YouTube stream already scheduled ("${existing.snippet?.title || existing.id}")`,
        };
        if (typeof globalThis !== 'undefined') {
          globalThis.__recentYoutubeScheduledBroadcast = { result: alreadyResult, createdAt: Date.now() };
        }
        return alreadyResult;
      }
    }

    // Also guard against brief YouTube read-index propagation lag right after creating a broadcast
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.__recentYoutubeScheduledBroadcast &&
      Date.now() - globalThis.__recentYoutubeScheduledBroadcast.createdAt < 25_000 &&
      globalThis.__recentYoutubeScheduledBroadcast.result.broadcastId
    ) {
      const recentId = globalThis.__recentYoutubeScheduledBroadcast.result.broadcastId;
      const directCheck = await getYoutubeBroadcastStatusById(accessToken, recentId);
      if (directCheck.lifeCycleStatus === 'ready' || directCheck.lifeCycleStatus === 'created') {
        return {
          ...globalThis.__recentYoutubeScheduledBroadcast.result,
          alreadyScheduled: true,
          title: directCheck.title || globalThis.__recentYoutubeScheduledBroadcast.result.title,
          lifeCycleStatus: directCheck.lifeCycleStatus,
          message: `📅 Upcoming YouTube stream already scheduled ("${directCheck.title || recentId}")`,
        };
      }
      if (
        directCheck.lifeCycleStatus === 'live' ||
        directCheck.lifeCycleStatus === 'liveStarting' ||
        directCheck.lifeCycleStatus === 'testing' ||
        directCheck.lifeCycleStatus === 'testStarting'
      ) {
        return {
          success: false,
          stillLive: true,
          broadcastId: recentId,
          lifeCycleStatus: directCheck.lifeCycleStatus,
          error: `An active YouTube broadcast is still ${directCheck.lifeCycleStatus} — wait until it ends before scheduling the next one.`,
        };
      }
    }

    const { streams, error: streamsErr } = await listYoutubeReusableStreams(accessToken);
    if (streamsErr) {
      return { success: false, error: `Could not load YouTube stream keys: ${streamsErr}` };
    }
    if (streams.length === 0) {
      return {
        success: false,
        noStreamKey: true,
        error: 'No reusable YouTube stream key found — open YouTube Studio → Go Live once to initialize a stream key.',
      };
    }

    const chosenStream =
      (options.preferredStreamId && streams.find((s) => s.id === options.preferredStreamId)) ||
      streams.find((s) => s.isReusable && s.title.toLowerCase().includes('default stream key')) ||
      streams.find((s) => s.isReusable) ||
      streams[0];

    const safeTitle = sanitizeYoutubeTitle(options.title) || 'YouTube Live Stream';
    const safeDescription = options.description ? sanitizeYoutubeDescription(options.description) : '';
    const privacy = options.privacyStatus || 'public';
    const latency = options.latencyPreference || 'low';
    const scheduledStartTime = new Date(Date.now() + 60_000).toISOString();

    const insertUrl = 'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status,contentDetails';
    const snippetPayload = {
      title: safeTitle,
      ...(safeDescription ? { description: safeDescription } : {}),
      scheduledStartTime,
    };
    const primaryPayload = {
      snippet: snippetPayload,
      status: {
        privacyStatus: privacy,
      },
      contentDetails: {
        enableAutoStart: true,
        enableAutoStop: true,
        enableDvr: true,
        latencyPreference: latency,
        monitorStream: {
          enableMonitorStream: false,
        },
      },
    };

    let insertRes = await fetch(insertUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(primaryPayload),
      cache: 'no-store',
    });
    let insertData = await insertRes.json().catch(() => ({} as Record<string, unknown>));

    // Fallback without optional latency/monitor fields if channel/stream rejects any optional field with 400
    if (!insertRes.ok && insertRes.status === 400) {
      insertRes = await fetch(insertUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippet: snippetPayload,
          status: {
            privacyStatus: privacy,
          },
          contentDetails: {
            enableAutoStart: true,
            enableAutoStop: true,
          },
        }),
        cache: 'no-store',
      });
      insertData = await insertRes.json().catch(() => ({} as Record<string, unknown>));
    }

    if (!insertRes.ok || typeof (insertData as any)?.id !== 'string') {
      const apiErr = (insertData as { error?: { message?: string } })?.error?.message || `HTTP ${insertRes.status}`;
      return { success: false, error: `Could not create scheduled broadcast: ${apiErr}` };
    }

    const createdId = String((insertData as any).id);

    // Bind broadcast to the selected static stream key
    const bindRes = await fetch(
      `https://www.googleapis.com/youtube/v3/liveBroadcasts/bind?id=${encodeURIComponent(createdId)}&streamId=${encodeURIComponent(chosenStream.id)}&part=id,snippet,status,contentDetails`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }
    );
    const bindData = await bindRes.json().catch(() => ({} as Record<string, unknown>));

    if (!bindRes.ok) {
      // Clean up orphaned unbound broadcast so failed binds don't clutter Studio
      fetch(`https://www.googleapis.com/youtube/v3/liveBroadcasts?id=${encodeURIComponent(createdId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
        cache: 'no-store',
      }).catch(() => {});
      const bindErr = (bindData as { error?: { message?: string } })?.error?.message || `HTTP ${bindRes.status}`;
      return {
        success: false,
        error: `Failed to bind stream key "${chosenStream.title}": ${bindErr}`,
      };
    }

    invalidateYoutubeLiveDetectorCache();

    const life = String((bindData as any)?.status?.lifeCycleStatus || 'ready');
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(createdId)}`;
    const studioUrl = `https://studio.youtube.com/video/${encodeURIComponent(createdId)}/livestreaming`;
    const createdResult: YoutubeScheduledBroadcastResult = {
      success: true,
      broadcastId: createdId,
      title: safeTitle,
      streamId: chosenStream.id,
      streamTitle: chosenStream.title,
      privacyStatus: privacy,
      lifeCycleStatus: life,
      watchUrl,
      studioUrl,
      message: `📅 Scheduled next stream ("${safeTitle}") bound to "${chosenStream.title}"`,
    };
    if (typeof globalThis !== 'undefined') {
      globalThis.__recentYoutubeScheduledBroadcast = { result: createdResult, createdAt: Date.now() };
    }
    return createdResult;
  };

  const promise = runCreate();
  if (typeof globalThis !== 'undefined') {
    globalThis.__inFlightYoutubeScheduleCreate = promise;
  }
  try {
    return await promise;
  } finally {
    if (typeof globalThis !== 'undefined' && globalThis.__inFlightYoutubeScheduleCreate === promise) {
      globalThis.__inFlightYoutubeScheduleCreate = undefined;
    }
  }
}

export async function deleteScheduledYoutubeBroadcast(
  accessToken: string,
  preferredBroadcastId?: string
): Promise<{
  success: boolean;
  broadcastId?: string;
  title?: string;
  noBroadcast?: boolean;
  stillLive?: boolean;
  message?: string;
  error?: string;
}> {
  const { broadcast, error: lookupError } = await findActiveOrUpcomingYoutubeBroadcast(accessToken);
  if (lookupError) {
    return { success: false, error: lookupError };
  }

  let targetId = broadcast?.id || '';
  let targetLife = broadcast?.status?.lifeCycleStatus || '';
  let targetTitle = broadcast?.snippet?.title || '';

  if (!targetId && preferredBroadcastId) {
    const direct = await getYoutubeBroadcastStatusById(accessToken, preferredBroadcastId);
    if (direct.error) {
      return { success: false, error: direct.error };
    }
    if (direct.lifeCycleStatus) {
      targetId = preferredBroadcastId;
      targetLife = direct.lifeCycleStatus;
      targetTitle = direct.title || '';
    }
  }

  if (!targetId) {
    return {
      success: false,
      noBroadcast: true,
      error: 'No upcoming scheduled YouTube stream found right now.',
    };
  }

  if (targetLife === 'live' || targetLife === 'liveStarting' || targetLife === 'testing' || targetLife === 'testStarting') {
    return {
      success: false,
      stillLive: true,
      broadcastId: targetId,
      error: `Cannot delete an active ${targetLife} broadcast — use End YouTube Stream instead.`,
    };
  }

  if (targetLife !== 'ready' && targetLife !== 'created') {
    return {
      success: false,
      noBroadcast: true,
      error: `No deletable scheduled stream found (status: ${targetLife || 'unknown'}).`,
    };
  }

  const delRes = await fetch(
    `https://www.googleapis.com/youtube/v3/liveBroadcasts?id=${encodeURIComponent(targetId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    }
  );

  if (!delRes.ok) {
    const errBody = await delRes.json().catch(() => ({} as Record<string, unknown>));
    const apiErr = (errBody as { error?: { message?: string } })?.error?.message || `HTTP ${delRes.status}`;
    return { success: false, broadcastId: targetId, error: `Failed to delete scheduled stream: ${apiErr}` };
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__recentYoutubeScheduledBroadcast = undefined;
  }
  invalidateYoutubeLiveDetectorCache();

  const label = targetTitle || targetId;
  return {
    success: true,
    broadcastId: targetId,
    title: label,
    message: `🗑️ Deleted scheduled YouTube stream ("${label}")`,
  };
}

/**
 * Idempotently schedules & binds the next YouTube broadcast once the previously active broadcast has completed.
 */
export async function tryAutoScheduleNextStreamOnEnd(params: {
  accessToken: string;
  settings: OverlaySettings;
  endedBroadcastId?: string;
  verifyEndedOnYoutube?: boolean;
}): Promise<{
  scheduled: YoutubeScheduledBroadcastResult | null;
  skipped?: boolean;
  reason?: string;
}> {
  const { accessToken, settings, verifyEndedOnYoutube } = params;
  if (!settings.youtubeConnected || !settings.youtubeAutoScheduleOnEnd) {
    return { scheduled: null, skipped: true, reason: 'disabled' };
  }

  const prevLiveId = (
    params.endedBroadcastId ||
    settings.youtubeLastKnownLiveBroadcastId ||
    settings.youtubeLastSyncedBroadcastId ||
    ''
  ).trim();

  if (!prevLiveId) {
    return { scheduled: null, skipped: true, reason: 'no_previous_live_id' };
  }

  if (settings.youtubeLastAutoScheduledFromBroadcastId === prevLiveId) {
    return { scheduled: null, skipped: true, reason: 'already_scheduled_for_broadcast' };
  }

  if (typeof globalThis !== 'undefined') {
    if (!globalThis.__inFlightYoutubeAutoSchedule) {
      globalThis.__inFlightYoutubeAutoSchedule = new Set<string>();
    }
    if (globalThis.__inFlightYoutubeAutoSchedule.has(prevLiveId)) {
      return { scheduled: null, skipped: true, reason: 'in_flight' };
    }
    globalThis.__inFlightYoutubeAutoSchedule.add(prevLiveId);
  }

  try {
    if (verifyEndedOnYoutube) {
      const check = await getYoutubeBroadcastStatusById(accessToken, prevLiveId);
      if (check.lifeCycleStatus !== 'complete') {
        return {
          scheduled: null,
          skipped: true,
          reason: check.lifeCycleStatus ? `broadcast_still_${check.lifeCycleStatus}` : 'broadcast_not_complete',
        };
      }
    }

    const title = await resolveFormattedYoutubeScheduleTitle(settings);
    const created = await createAndBindScheduledYoutubeStream(accessToken, {
      title,
      description: settings.youtubeScheduleDescription || '',
      privacyStatus: settings.youtubeSchedulePrivacy || 'public',
      latencyPreference: settings.youtubeScheduleLatency || 'low',
      preferredStreamId: settings.youtubeScheduleStreamId || undefined,
    });

    if (created.success && created.broadcastId) {
      const nextStatusMsg = created.alreadyScheduled
        ? created.message || `📅 Upcoming YouTube stream already ready ("${created.title}")`
        : `📅 Auto-scheduled next YouTube stream ("${created.title}")`;
      await patchLatestOverlaySettings({
        youtubeLastAutoScheduledFromBroadcastId: prevLiveId,
        youtubeLastKnownLiveBroadcastId: '',
        youtubeLastSyncedBroadcastId: created.broadcastId,
        youtubeLastSyncedTitle: created.title || settings.youtubeLastSyncedTitle,
        youtubeLastSyncStatus: nextStatusMsg,
        youtubeLastSyncedAt: Date.now(),
      });
    } else if (created.error && !created.stillLive) {
      await patchLatestOverlaySettings({
        youtubeLastSyncStatus: `⚠️ Auto-schedule failed: ${created.error}`,
        youtubeLastSyncedAt: Date.now(),
      });
    }

    return { scheduled: created };
  } finally {
    if (typeof globalThis !== 'undefined') {
      globalThis.__inFlightYoutubeAutoSchedule?.delete(prevLiveId);
    }
  }
}

/**
 * Automatically ends the active YouTube broadcast when OBS stops streaming and immediately runs
 * Auto-Schedule Next Stream (instead of waiting 2-5+ minutes for passive YouTube Auto-Stop).
 */
export async function autoEndYoutubeStreamAfterObsStop(options?: {
  accessToken?: string;
  verifyObsStillStopped?: boolean;
}): Promise<{
  success: boolean;
  ended?: boolean;
  broadcastId?: string;
  message?: string;
  scheduled?: YoutubeScheduledBroadcastResult | null;
  skipped?: boolean;
  reason?: string;
  error?: string;
}> {
  if (typeof globalThis !== 'undefined' && globalThis.__inFlightYoutubeAutoEnd) {
    return globalThis.__inFlightYoutubeAutoEnd;
  }

  const run = async () => {
    const settings = await loadLatestOverlaySettings();
    if (!settings?.youtubeConnected || !settings.youtubeAutoEndOnObsStop) {
      return { success: true, skipped: true, reason: 'auto_end_disabled' };
    }

    if (options?.verifyObsStillStopped !== false) {
      let obsStreaming = Boolean((globalThis as { __cachedObsTelemetry?: { streaming?: boolean } })?.__cachedObsTelemetry?.streaming);
      try {
        const kvTelemetry = await kv.get<{ streaming?: boolean }>('obs_telemetry');
        if (kvTelemetry && typeof kvTelemetry.streaming === 'boolean') {
          obsStreaming = kvTelemetry.streaming;
        }
      } catch {}
      if (obsStreaming) {
        return { success: true, skipped: true, reason: 'obs_streaming_resumed' };
      }
    }

    let accessToken = options?.accessToken;
    if (!accessToken) {
      const tokenRes = await getValidYoutubeAccessToken();
      if ('error' in tokenRes) {
        return { success: false, error: tokenRes.error };
      }
      accessToken = tokenRes.accessToken;
    }

    const ended = await endYoutubeBroadcast(accessToken);
    if (!ended.success) {
      if (ended.noBroadcast || !ended.broadcastId) {
        return { success: true, skipped: true, reason: 'no_active_broadcast' };
      }
      // If stream is still ready/created (not live), don't show error
      if (ended.lifeCycleStatus === 'ready' || ended.lifeCycleStatus === 'created') {
        return { success: true, skipped: true, reason: 'already_ready' };
      }
      return { success: false, error: ended.error || 'Could not auto-end YouTube stream' };
    }

    invalidateYoutubeLiveDetectorCache();
    const endedTitle = ended.title || 'Live';
    const endedMsg = `🛑 Auto-ended YouTube stream on OBS stop ("${endedTitle}")`;

    const postEndSettings = await patchLatestOverlaySettings({
      youtubeLastKnownLiveBroadcastId: '',
      youtubeLastSyncedBroadcastId: '',
      youtubeLastSyncedAt: Date.now(),
      youtubeLastSyncStatus: endedMsg,
    });

    if (postEndSettings.youtubeAutoScheduleOnEnd && ended.broadcastId) {
      const autoRes = await tryAutoScheduleNextStreamOnEnd({
        accessToken,
        settings: postEndSettings,
        endedBroadcastId: ended.broadcastId,
      });
      const scheduled = autoRes.scheduled;
      if (scheduled?.success && scheduled.broadcastId) {
        const combinedMsg = `🛑 Auto-ended "${endedTitle}" & 📅 scheduled next ("${scheduled.title || 'Live'}")`;
        await patchLatestOverlaySettings({ youtubeLastSyncStatus: combinedMsg });
        return {
          success: true,
          ended: true,
          broadcastId: ended.broadcastId,
          message: combinedMsg,
          scheduled,
        };
      }
    }

    return {
      success: true,
      ended: true,
      broadcastId: ended.broadcastId,
      message: endedMsg,
      scheduled: null,
    };
  };

  const promise = run();
  if (typeof globalThis !== 'undefined') {
    globalThis.__inFlightYoutubeAutoEnd = promise;
  }
  try {
    return await promise;
  } finally {
    if (typeof globalThis !== 'undefined' && globalThis.__inFlightYoutubeAutoEnd === promise) {
      globalThis.__inFlightYoutubeAutoEnd = undefined;
    }
  }
}


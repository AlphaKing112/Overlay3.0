import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import {
  fetchAuthoritativeTwitchTitle,
  findActiveOrUpcomingYoutubeBroadcast,
  getValidYoutubeAccessToken,
  sanitizeYoutubeTitle,
  updateYoutubeBroadcastTitle,
} from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const isAdmin = await verifyAuth();
    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const force = Boolean(body?.force) && isAdmin;
    const manualTitle = typeof body?.overrideTitle === 'string' && isAdmin ? body.overrideTitle : null;

    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };

    if (!settings.youtubeTitleSyncEnabled && !isAdmin) {
      return NextResponse.json(
        { success: false, skipped: true, reason: 'YouTube title auto-sync is disabled.' },
        { status: 200 }
      );
    }

    if (!settings.youtubeConnected) {
      return NextResponse.json(
        { success: false, error: 'YouTube account is not connected yet.' },
        { status: 400 }
      );
    }

    // Read authoritative live channel title directly from Twitch Helix (prevents unauthenticated spoofing)
    let rawTitle = manualTitle;
    if (!rawTitle) {
      const twitchRes = await fetchAuthoritativeTwitchTitle(settings);
      if (!twitchRes.title) {
        return NextResponse.json(
          { success: false, error: twitchRes.error || 'Could not read live Twitch title.' },
          { status: 400 }
        );
      }
      rawTitle = twitchRes.title;
    }

    const sanitizedTitle = sanitizeYoutubeTitle(rawTitle);
    if (!sanitizedTitle) {
      return NextResponse.json(
        { success: false, error: 'Twitch title was empty after formatting.' },
        { status: 400 }
      );
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      const nextStatus = `⚠️ ${tokenResult.error}`;
      await persistOverlaySettings({
        ...settings,
        ...(tokenResult.invalidGrant ? { youtubeConnected: false } : {}),
        youtubeLastSyncStatus: nextStatus,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, error: tokenResult.error, invalidGrant: Boolean(tokenResult.invalidGrant) },
        { status: 401 }
      );
    }

    const { broadcast, error: lookupError } = await findActiveOrUpcomingYoutubeBroadcast(
      tokenResult.accessToken
    );

    if (lookupError) {
      const nextStatus = `⚠️ YouTube lookup failed: ${lookupError}`;
      await persistOverlaySettings({
        ...settings,
        youtubeLastSyncStatus: nextStatus,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json({ success: false, error: lookupError }, { status: 502 });
    }

    if (!broadcast) {
      const msg = 'No active or upcoming YouTube live stream found right now (start your stream in OBS or schedule one in Studio).';
      await persistOverlaySettings({
        ...settings,
        youtubeLastSyncStatus: `⏳ ${msg}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json({
        success: false,
        skipped: true,
        noBroadcast: true,
        twitchTitle: sanitizedTitle,
        message: msg,
      });
    }

    if (
      !force &&
      settings.youtubeLastSyncedTitle === sanitizedTitle &&
      settings.youtubeLastSyncedBroadcastId === broadcast.id &&
      (broadcast.snippet?.title || '').trim() === sanitizedTitle
    ) {
      return NextResponse.json({
        success: true,
        skipped: true,
        alreadySynced: true,
        broadcastId: broadcast.id,
        title: sanitizedTitle,
      });
    }

    const updateRes = await updateYoutubeBroadcastTitle(
      tokenResult.accessToken,
      broadcast,
      sanitizedTitle
    );

    if (!updateRes.success) {
      const errText = updateRes.error || 'Failed to update YouTube broadcast title';
      await persistOverlaySettings({
        ...settings,
        youtubeLastSyncStatus: `❌ ${errText}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json({ success: false, error: errText }, { status: 502 });
    }

    const lifeStatus = broadcast.status?.lifeCycleStatus || 'active';
    const statusText = updateRes.quotaSkipped
      ? `✅ YouTube (${lifeStatus}) already matched: "${sanitizedTitle}"`
      : `✅ Synced (${lifeStatus}): "${sanitizedTitle}"`;

    await persistOverlaySettings({
      ...settings,
      youtubeLastSyncedTitle: sanitizedTitle,
      youtubeLastSyncedBroadcastId: broadcast.id,
      youtubeLastSyncedAt: Date.now(),
      youtubeLastSyncStatus: statusText,
    });

    return NextResponse.json({
      success: true,
      updated: !updateRes.quotaSkipped,
      broadcastId: broadcast.id,
      lifeCycleStatus: lifeStatus,
      title: sanitizedTitle,
      message: statusText,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Unexpected sync error' },
      { status: 500 }
    );
  }
}

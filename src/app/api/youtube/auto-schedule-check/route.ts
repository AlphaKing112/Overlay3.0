import { NextResponse } from 'next/server';
import { loadLatestOverlaySettings } from '@/lib/server-settings-store';
import {
  fetchYoutubeLiveDetectorStatus,
  getValidYoutubeAccessToken,
  tryAutoScheduleNextStreamOnEnd,
} from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

/**
 * Lightweight endpoint called by /overlay shortly after OBS stops streaming so that
 * when YouTube's Auto-Stop finalizes the broadcast, the next scheduled stream is created automatically.
 */
export async function POST() {
  try {
    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    if (!settings.youtubeConnected || !settings.youtubeAutoScheduleOnEnd) {
      return NextResponse.json({ success: true, skipped: true, reason: 'disabled' });
    }

    const prevLiveId = (
      settings.youtubeLastKnownLiveBroadcastId ||
      settings.youtubeLastSyncedBroadcastId ||
      ''
    ).trim();

    if (!prevLiveId || settings.youtubeLastAutoScheduledFromBroadcastId === prevLiveId) {
      return NextResponse.json({ success: true, skipped: true, reason: 'nothing_pending' });
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      return NextResponse.json({ success: false, skipped: true, error: tokenResult.error }, { status: 401 });
    }

    const { status } = await fetchYoutubeLiveDetectorStatus(tokenResult.accessToken, { forceRefresh: true });
    if (status.isLive || status.isStartingOrTesting) {
      return NextResponse.json({ success: true, skipped: true, reason: 'youtube_still_live', lifeCycleStatus: status.lifeCycleStatus });
    }
    if (status.lifeCycleStatus === 'ready' || status.lifeCycleStatus === 'created') {
      return NextResponse.json({ success: true, skipped: true, reason: 'already_scheduled', broadcastId: status.broadcastId });
    }

    const autoRes = await tryAutoScheduleNextStreamOnEnd({
      accessToken: tokenResult.accessToken,
      settings,
      endedBroadcastId: prevLiveId,
      verifyEndedOnYoutube: true,
    });

    if (autoRes.scheduled?.success) {
      return NextResponse.json({
        success: true,
        scheduled: autoRes.scheduled,
      });
    }

    return NextResponse.json({
      success: true,
      skipped: true,
      reason: autoRes.reason || autoRes.scheduled?.error || 'not_complete',
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Auto-schedule check failed' },
      { status: 500 }
    );
  }
}

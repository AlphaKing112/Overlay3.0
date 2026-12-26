import { NextRequest, NextResponse } from 'next/server';
import { loadLatestOverlaySettings } from '@/lib/server-settings-store';
import {
  autoEndYoutubeStreamAfterObsStop,
  fetchYoutubeLiveDetectorStatus,
  getValidYoutubeAccessToken,
  tryAutoScheduleNextStreamOnEnd,
} from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

/**
 * Called by /overlay or /low-bitrate after OBS stops streaming.
 * When Auto-End on OBS Stop is enabled, immediately finalizes the active YouTube broadcast
 * and creates the next scheduled stream; otherwise checks if YouTube Auto-Stop finished.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    if (!settings.youtubeConnected || (!settings.youtubeAutoScheduleOnEnd && !settings.youtubeAutoEndOnObsStop)) {
      return NextResponse.json({ success: true, skipped: true, reason: 'disabled' });
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      return NextResponse.json({ success: false, skipped: true, error: tokenResult.error }, { status: 401 });
    }

    if (body?.endActiveIfLive && settings.youtubeAutoEndOnObsStop) {
      const autoEndRes = await autoEndYoutubeStreamAfterObsStop({
        accessToken: tokenResult.accessToken,
        verifyObsStillStopped: true,
      });
      if (autoEndRes.ended) {
        return NextResponse.json({
          success: true,
          autoEnded: true,
          message: autoEndRes.message,
          scheduled: autoEndRes.scheduled || null,
        });
      }
      if (!autoEndRes.success && autoEndRes.error) {
        return NextResponse.json({ success: false, error: autoEndRes.error }, { status: 502 });
      }
    }

    if (!settings.youtubeAutoScheduleOnEnd) {
      return NextResponse.json({ success: true, skipped: true, reason: 'auto_schedule_disabled' });
    }

    const prevLiveId = (
      settings.youtubeLastKnownLiveBroadcastId ||
      settings.youtubeLastSyncedBroadcastId ||
      ''
    ).trim();

    if (!prevLiveId || settings.youtubeLastAutoScheduledFromBroadcastId === prevLiveId) {
      return NextResponse.json({ success: true, skipped: true, reason: 'nothing_pending' });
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

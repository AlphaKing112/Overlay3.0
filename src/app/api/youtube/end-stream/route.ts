import { NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, patchLatestOverlaySettings } from '@/lib/server-settings-store';
import {
  endYoutubeBroadcast,
  getValidYoutubeAccessToken,
  invalidateYoutubeLiveDetectorCache,
  tryAutoScheduleNextStreamOnEnd,
} from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function POST() {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    if (!settings.youtubeConnected) {
      return NextResponse.json(
        { success: false, error: 'YouTube account is not connected yet.' },
        { status: 400 }
      );
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      const nextStatus = `⚠️ ${tokenResult.error}`;
      await patchLatestOverlaySettings({
        ...(tokenResult.invalidGrant ? { youtubeConnected: false } : {}),
        youtubeLastSyncStatus: nextStatus,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, error: tokenResult.error, invalidGrant: Boolean(tokenResult.invalidGrant) },
        { status: 401 }
      );
    }

    const result = await endYoutubeBroadcast(tokenResult.accessToken);
    if (!result.success) {
      const errText = result.error || 'Could not end YouTube stream';
      const prefix = result.noBroadcast ? 'ℹ️' : '❌';
      await patchLatestOverlaySettings({
        youtubeLastSyncStatus: `${prefix} ${errText}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, noBroadcast: Boolean(result.noBroadcast), error: errText },
        { status: result.noBroadcast ? 404 : 502 }
      );
    }

    const endedTitle = result.title || 'Live';
    const message = `🛑 Ended YouTube stream ("${endedTitle}")`;
    invalidateYoutubeLiveDetectorCache();

    const postEndSettings = await patchLatestOverlaySettings({
      youtubeLastKnownLiveBroadcastId: '',
      youtubeLastSyncedBroadcastId: '',
      youtubeLastSyncedAt: Date.now(),
      youtubeLastSyncStatus: message,
    });

    if (settings.youtubeAutoScheduleOnEnd && result.broadcastId) {
      const autoRes = await tryAutoScheduleNextStreamOnEnd({
        accessToken: tokenResult.accessToken,
        settings: postEndSettings,
        endedBroadcastId: result.broadcastId,
      });
      const scheduled = autoRes.scheduled;
      if (scheduled?.success && scheduled.broadcastId) {
        const combinedMsg = `🛑 Ended "${endedTitle}" & 📅 scheduled next stream ("${scheduled.title || 'Live'}")`;
        await patchLatestOverlaySettings({ youtubeLastSyncStatus: combinedMsg });
        return NextResponse.json({
          success: true,
          broadcastId: result.broadcastId,
          title: result.title,
          lifeCycleStatus: result.lifeCycleStatus || 'complete',
          message: combinedMsg,
          scheduledNext: {
            broadcastId: scheduled.broadcastId,
            title: scheduled.title,
            streamTitle: scheduled.streamTitle,
            watchUrl: scheduled.watchUrl,
            privacyStatus: scheduled.privacyStatus,
          },
        });
      }
    }

    return NextResponse.json({
      success: true,
      broadcastId: result.broadcastId,
      title: result.title,
      lifeCycleStatus: result.lifeCycleStatus || 'complete',
      message,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Unexpected end-stream error' },
      { status: 500 }
    );
  }
}

import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, patchLatestOverlaySettings } from '@/lib/server-settings-store';
import {
  autoEndYoutubeStreamAfterObsStop,
  fetchYoutubeLiveDetectorStatus,
  getValidYoutubeAccessToken,
  tryAutoScheduleNextStreamOnEnd,
} from '@/lib/youtube-oauth';
import type { ObsTelemetryStats } from '@/types/obs-telemetry';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ connected: false, error: 'Unauthorized' }, { status: 401 });
    }

    const forceRefresh = request.nextUrl.searchParams.get('refresh') === '1';
    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };

    if (!settings.youtubeConnected) {
      return NextResponse.json({
        connected: false,
        isLive: false,
        isStartingOrTesting: false,
        lifeCycleStatus: 'offline',
        checkedAt: Date.now(),
      });
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      if (tokenResult.invalidGrant) {
        await patchLatestOverlaySettings({
          youtubeConnected: false,
          youtubeLastSyncStatus: `⚠️ ${tokenResult.error}`,
          youtubeLastSyncedAt: Date.now(),
        });
      }
      return NextResponse.json(
        {
          connected: !tokenResult.invalidGrant,
          isLive: false,
          isStartingOrTesting: false,
          lifeCycleStatus: 'offline',
          error: tokenResult.error,
          invalidGrant: Boolean(tokenResult.invalidGrant),
          checkedAt: Date.now(),
        },
        { status: 401 }
      );
    }

    const { status, error } = await fetchYoutubeLiveDetectorStatus(tokenResult.accessToken, {
      forceRefresh,
    });

    if (error) {
      return NextResponse.json({ ...status, error }, { status: 502 });
    }

    // Track last seen active live broadcast; also enforce Auto-End if OBS already stopped past the grace delay
    if ((status.isLive || status.isStartingOrTesting) && settings.youtubeAutoEndOnObsStop) {
      let obsTelem: ObsTelemetryStats | undefined =
        typeof globalThis !== 'undefined'
          ? (globalThis as { __cachedObsTelemetry?: ObsTelemetryStats }).__cachedObsTelemetry
          : undefined;
      if (!obsTelem) {
        try {
          obsTelem = (await kv.get<ObsTelemetryStats>('obs_telemetry')) || undefined;
        } catch {}
      }
      const graceMs = Math.max(0, settings.youtubeAutoEndGraceSeconds ?? 15) * 1000;
      const stoppedAt = obsTelem?.lastStreamStoppedAt || 0;
      const startedAt = obsTelem?.lastStreamStartedAt || 0;
      if (
        obsTelem &&
        !obsTelem.streaming &&
        stoppedAt > startedAt &&
        Date.now() - stoppedAt >= graceMs &&
        Date.now() - stoppedAt < 10 * 60 * 1000
      ) {
        const autoEndRes = await autoEndYoutubeStreamAfterObsStop({
          accessToken: tokenResult.accessToken,
          verifyObsStillStopped: true,
        });
        if (autoEndRes.ended) {
          const nextScheduled = autoEndRes.scheduled;
          return NextResponse.json({
            connected: true,
            isLive: false,
            isStartingOrTesting: false,
            lifeCycleStatus: nextScheduled?.broadcastId ? 'ready' : 'offline',
            broadcastId: nextScheduled?.broadcastId || undefined,
            title: nextScheduled?.title || '',
            privacyStatus: nextScheduled?.privacyStatus,
            watchUrl: nextScheduled?.watchUrl,
            studioUrl: nextScheduled?.studioUrl,
            checkedAt: Date.now(),
            cached: false,
            autoScheduledNext: nextScheduled || undefined,
          });
        }
      }
    }

    if (status.isLive && status.broadcastId && settings.youtubeLastKnownLiveBroadcastId !== status.broadcastId) {
      await patchLatestOverlaySettings({
        youtubeLastKnownLiveBroadcastId: status.broadcastId,
      });
    } else if (
      !status.isLive &&
      !status.isStartingOrTesting &&
      status.lifeCycleStatus === 'offline' &&
      settings.youtubeAutoScheduleOnEnd
    ) {
      const prevLiveId = (
        settings.youtubeLastKnownLiveBroadcastId ||
        settings.youtubeLastSyncedBroadcastId ||
        ''
      ).trim();
      if (prevLiveId && settings.youtubeLastAutoScheduledFromBroadcastId !== prevLiveId) {
        const autoRes = await tryAutoScheduleNextStreamOnEnd({
          accessToken: tokenResult.accessToken,
          settings,
          endedBroadcastId: prevLiveId,
          verifyEndedOnYoutube: true,
        });
        if (autoRes.scheduled?.success && autoRes.scheduled.broadcastId) {
          return NextResponse.json({
            connected: true,
            isLive: false,
            isStartingOrTesting: false,
            lifeCycleStatus: 'ready',
            broadcastId: autoRes.scheduled.broadcastId,
            title: autoRes.scheduled.title || '',
            privacyStatus: autoRes.scheduled.privacyStatus,
            watchUrl: autoRes.scheduled.watchUrl,
            checkedAt: Date.now(),
            cached: false,
            autoScheduledNext: autoRes.scheduled,
          });
        }
      }
    }

    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      {
        connected: false,
        isLive: false,
        isStartingOrTesting: false,
        lifeCycleStatus: 'offline',
        error: err instanceof Error ? err.message : 'Status check error',
        checkedAt: Date.now(),
      },
      { status: 500 }
    );
  }
}

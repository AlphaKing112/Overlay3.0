import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import { fetchYoutubeLiveDetectorStatus, getValidYoutubeAccessToken } from '@/lib/youtube-oauth';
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
        await persistOverlaySettings({
          ...settings,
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

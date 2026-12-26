import { NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import { getValidYoutubeAccessToken, listYoutubeReusableStreams } from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    if (!settings.youtubeConnected) {
      return NextResponse.json({ success: true, streams: [], selectedStreamId: '' });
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
        { success: false, streams: [], error: tokenResult.error, invalidGrant: Boolean(tokenResult.invalidGrant) },
        { status: 401 }
      );
    }

    const { streams, error } = await listYoutubeReusableStreams(tokenResult.accessToken);
    if (error) {
      return NextResponse.json({ success: false, streams: [], error }, { status: 502 });
    }

    return NextResponse.json({
      success: true,
      streams,
      selectedStreamId: settings.youtubeScheduleStreamId || streams[0]?.id || '',
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, streams: [], error: err instanceof Error ? err.message : 'Failed to list YouTube stream keys' },
      { status: 500 }
    );
  }
}

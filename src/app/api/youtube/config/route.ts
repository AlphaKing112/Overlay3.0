import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import { loadYoutubeSecrets, saveYoutubeSecrets } from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

function getOrigin(request: NextRequest): string {
  const fwdHost = request.headers.get('x-forwarded-host');
  const fwdProto = request.headers.get('x-forwarded-proto') || 'https';
  if (fwdHost) return `${fwdProto}://${fwdHost}`;
  return request.nextUrl.origin;
}

export async function GET(request: NextRequest) {
  const isAuth = await verifyAuth();
  if (!isAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const [secrets, settings] = await Promise.all([
    loadYoutubeSecrets(),
    loadLatestOverlaySettings(),
  ]);

  const clientId = secrets.clientId || '';
  const hasClientSecret = Boolean(secrets.clientSecret);
  const origin = getOrigin(request);

  return NextResponse.json({
    hasClientId: Boolean(clientId),
    hasClientSecret,
    clientId,
    connected: Boolean(secrets.refreshToken || settings?.youtubeConnected),
    channelId: secrets.channelId || settings?.youtubeChannelId || '',
    channelTitle: secrets.channelTitle || settings?.youtubeChannelTitle || '',
    enabled: Boolean(settings?.youtubeTitleSyncEnabled),
    lastSyncedTitle: settings?.youtubeLastSyncedTitle || '',
    lastSyncedAt: settings?.youtubeLastSyncedAt || 0,
    lastSyncStatus: settings?.youtubeLastSyncStatus || '',
    redirectUri: `${origin}/api/youtube/callback`,
  });
}

export async function POST(request: NextRequest) {
  const isAuth = await verifyAuth();
  if (!isAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();

    if (body?.action === 'disconnect') {
      const secrets = await loadYoutubeSecrets();
      if (secrets.accessToken) {
        fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(secrets.accessToken)}`, {
          method: 'POST',
        }).catch(() => {});
      }
      await saveYoutubeSecrets({
        refreshToken: '',
        accessToken: '',
        accessTokenExpiresAt: 0,
        channelId: '',
        channelTitle: '',
      });

      const current = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
      await persistOverlaySettings({
        ...current,
        youtubeConnected: false,
        youtubeChannelId: '',
        youtubeChannelTitle: '',
        youtubeLastSyncStatus: 'Disconnected',
        youtubeLastSyncedAt: Date.now(),
      });

      return NextResponse.json({ success: true, connected: false });
    }

    const rawClientId = typeof body?.clientId === 'string' ? body.clientId.trim() : undefined;
    const rawClientSecret = typeof body?.clientSecret === 'string' ? body.clientSecret.trim() : undefined;

    const existingSecrets = await loadYoutubeSecrets();
    const nextClientId = rawClientId !== undefined ? rawClientId : (existingSecrets.clientId || '');
    // Preserve existing stored clientSecret when user leaves password input empty during re-save
    const nextClientSecret =
      rawClientSecret !== undefined && rawClientSecret !== ''
        ? rawClientSecret
        : (existingSecrets.clientSecret || '');

    if (!nextClientId) {
      return NextResponse.json({ error: 'Google OAuth Client ID is required.' }, { status: 400 });
    }
    if (!nextClientSecret) {
      return NextResponse.json({ error: 'Google OAuth Client Secret is required.' }, { status: 400 });
    }

    await saveYoutubeSecrets({
      clientId: nextClientId,
      clientSecret: nextClientSecret,
    });

    const current = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    await persistOverlaySettings({
      ...current,
      youtubeHasClientConfig: true,
    });

    return NextResponse.json({
      success: true,
      hasClientId: true,
      hasClientSecret: true,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to save YouTube config' },
      { status: 500 }
    );
  }
}


import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import {
  fetchYoutubeChannelInfo,
  loadYoutubeSecrets,
  saveYoutubeSecrets,
  verifySignedOAuthState,
} from '@/lib/youtube-oauth';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

function getOrigin(request: NextRequest): string {
  const fwdHost = request.headers.get('x-forwarded-host');
  const fwdProto = request.headers.get('x-forwarded-proto') || 'https';
  if (fwdHost) return `${fwdProto}://${fwdHost}`;
  return request.nextUrl.origin;
}

export async function GET(request: NextRequest) {
  const origin = getOrigin(request);
  const { searchParams } = request.nextUrl;
  const code = searchParams.get('code');
  const state = searchParams.get('state') || '';
  const oauthErr = searchParams.get('error');
  const expectedNonce = request.cookies.get('yt_oauth_nonce')?.value || '';

  const stateCheck = verifySignedOAuthState(state, expectedNonce);
  const returnTo = stateCheck.returnTo || '/settings';

  const redirectWithError = (msg: string) => {
    const res = NextResponse.redirect(
      new URL(`${returnTo}?youtube_error=${encodeURIComponent(msg)}`, origin)
    );
    res.cookies.delete('yt_oauth_nonce');
    return res;
  };

  const isAuth = await verifyAuth();
  if (!isAuth) {
    return NextResponse.redirect(new URL('/login', origin));
  }

  if (oauthErr) {
    return redirectWithError(`Google OAuth denied: ${oauthErr}`);
  }

  if (!stateCheck.valid || !code) {
    return redirectWithError('Invalid or expired YouTube OAuth state. Please try again.');
  }

  try {
    const secrets = await loadYoutubeSecrets();
    if (!secrets.clientId || !secrets.clientSecret) {
      return redirectWithError('Google Client ID or Client Secret missing.');
    }

    const redirectUri = `${origin}/api/youtube/callback`;
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: secrets.clientId,
        client_secret: secrets.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
      cache: 'no-store',
    });

    const tokenData = await tokenRes.json().catch(() => ({} as Record<string, unknown>));
    if (!tokenRes.ok || typeof tokenData.access_token !== 'string') {
      const desc = String(tokenData.error_description || tokenData.error || `HTTP ${tokenRes.status}`);
      return redirectWithError(`Token exchange failed: ${desc}`);
    }

    const expiresIn = typeof tokenData.expires_in === 'number' ? tokenData.expires_in : 3600;
    const refreshToken =
      typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
        ? tokenData.refresh_token
        : secrets.refreshToken || '';

    const channelInfo = await fetchYoutubeChannelInfo(tokenData.access_token);
    const channelId = channelInfo?.channelId || secrets.channelId || '';
    const channelTitle = channelInfo?.channelTitle || secrets.channelTitle || 'YouTube Channel';

    await saveYoutubeSecrets({
      accessToken: tokenData.access_token,
      accessTokenExpiresAt: Date.now() + expiresIn * 1000,
      ...(refreshToken ? { refreshToken } : {}),
      channelId,
      channelTitle,
    });

    const current = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    await persistOverlaySettings({
      ...current,
      youtubeHasClientConfig: true,
      youtubeConnected: true,
      youtubeTitleSyncEnabled: true,
      youtubeChannelId: channelId,
      youtubeChannelTitle: channelTitle,
      youtubeLastSyncStatus: `Connected as ${channelTitle}`,
      youtubeLastSyncedAt: Date.now(),
    });

    const successUrl = new URL(`${returnTo}?youtube=connected`, origin);
    const response = NextResponse.redirect(successUrl);
    response.cookies.delete('yt_oauth_nonce');
    return response;
  } catch (err) {
    return redirectWithError(err instanceof Error ? err.message : 'Unexpected OAuth error');
  }
}


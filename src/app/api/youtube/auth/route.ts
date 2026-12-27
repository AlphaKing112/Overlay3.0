import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { createSignedOAuthState, loadYoutubeSecrets } from '@/lib/youtube-oauth';

export const dynamic = 'force-dynamic';

function getOrigin(request: NextRequest): string {
  const fwdHost = request.headers.get('x-forwarded-host');
  const fwdProto = request.headers.get('x-forwarded-proto') || 'https';
  if (fwdHost) return `${fwdProto}://${fwdHost}`;
  return request.nextUrl.origin;
}

export async function GET(request: NextRequest) {
  const origin = getOrigin(request);
  const returnToParam = request.nextUrl.searchParams.get('returnTo') || '/settings';
  const returnTo = returnToParam.startsWith('/') && !returnToParam.startsWith('//') ? returnToParam : '/settings';

  const isAuth = await verifyAuth();
  if (!isAuth) {
    return NextResponse.redirect(new URL('/login', origin));
  }

  const secrets = await loadYoutubeSecrets();
  if (!secrets.clientId || !secrets.clientSecret) {
    return NextResponse.redirect(
      new URL(`${returnTo}?youtube_error=${encodeURIComponent('Save your Google Client ID and Client Secret first.')}`, origin)
    );
  }

  const nonce = crypto.randomBytes(16).toString('hex');
  const state = createSignedOAuthState({ nonce, returnTo, ts: Date.now() });
  const redirectUri = `${origin}/api/youtube/callback`;

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', secrets.clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/youtube');
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('state', state);

  const response = NextResponse.redirect(authUrl.toString());
  response.cookies.set('yt_oauth_nonce', nonce, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 60 * 15,
    path: '/',
  });
  return response;
}


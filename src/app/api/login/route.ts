import { NextRequest, NextResponse } from 'next/server';
import { OverlayLogger } from '@/lib/logger';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  createSessionToken,
  getClientIpFromRequest,
  recordLoginFailure,
  timingSafeEqualStr,
} from '@/lib/api-auth';

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

export async function POST(request: NextRequest) {
  try {
    if (!ADMIN_PASSWORD) {
      OverlayLogger.error('ADMIN_PASSWORD environment variable is not set');
      return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
    }

    const clientIp = getClientIpFromRequest(request);
    const rateCheck = checkLoginRateLimit(clientIp);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        { error: 'Too many failed login attempts. Please wait and try again.' },
        { status: 429, headers: { 'Retry-After': String(rateCheck.retryAfterSec) } }
      );
    }

    const body = await request.json();
    const password = typeof body?.password === 'string' ? body.password : '';

    if (await timingSafeEqualStr(password, ADMIN_PASSWORD)) {
      clearLoginFailures(clientIp);

      const maxAge =
        process.env.NODE_ENV === 'development'
          ? 60 * 60 * 24 * 30 // 30 days for development
          : 60 * 60 * 24 * 7; // 7 days for production

      const token = await createSessionToken(maxAge);
      if (!token) {
        return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
      }

      const response = NextResponse.json({ success: true });
      response.cookies.set('auth-token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge,
      });

      return response;
    }

    recordLoginFailure(clientIp);
    return NextResponse.json({ error: 'Invalid password' }, { status: 401 });
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
}

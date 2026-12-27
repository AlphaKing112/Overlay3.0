import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  createSessionToken,
  getClientIpFromRequest,
  recordLoginFailure,
  timingSafeEqualStr,
} from '@/lib/api-auth';

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    if (!ADMIN_PASSWORD) {
      return NextResponse.json(
        { success: false, error: 'Admin password not configured. Please set ADMIN_PASSWORD environment variable.' },
        { status: 500 }
      );
    }

    const clientIp = getClientIpFromRequest(request);
    const rateCheck = checkLoginRateLimit(clientIp);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        { success: false, error: 'Too many failed login attempts. Please try again later.' },
        { status: 429, headers: { 'Retry-After': String(rateCheck.retryAfterSec) } }
      );
    }

    const body = await request.json();
    const password = typeof body?.password === 'string' ? body.password : '';

    if (await timingSafeEqualStr(password, ADMIN_PASSWORD)) {
      clearLoginFailures(clientIp);
      const maxAge = 60 * 60 * 24; // 24 hours
      const token = await createSessionToken(maxAge);
      if (!token) {
        return NextResponse.json({ success: false, error: 'Server configuration error' }, { status: 500 });
      }

      const cookieStore = await cookies();
      cookieStore.set('auth-token', token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge,
        path: '/',
      });

      return NextResponse.json({ success: true });
    }

    recordLoginFailure(clientIp);
    return NextResponse.json({ success: false, error: 'Invalid credentials' }, { status: 401 });
  } catch {
    return NextResponse.json({ success: false, error: 'Login failed' }, { status: 500 });
  }
}

import { NextResponse } from 'next/server';
import { createSessionToken, verifyAuth } from '@/lib/api-auth';

export async function POST(): Promise<NextResponse> {
  try {
    const isAuthenticated = await verifyAuth();

    if (!isAuthenticated) {
      return NextResponse.json(
        { success: false, error: 'Not authenticated' },
        { status: 401 }
      );
    }

    const maxAge = 60 * 60 * 24 * 30; // 30 days
    const token = await createSessionToken(maxAge);
    if (!token) {
      return NextResponse.json(
        { success: false, error: 'Server configuration error' },
        { status: 500 }
      );
    }

    const response = NextResponse.json({
      success: true,
      message: 'Session refreshed successfully',
    });

    response.cookies.set('auth-token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge,
    });

    console.log('🔄 Session refresh successful');
    return response;
  } catch (error) {
    console.error('Session refresh error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to refresh session' },
      { status: 500 }
    );
  }
}

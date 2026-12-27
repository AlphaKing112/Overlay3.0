import { NextRequest, NextResponse } from 'next/server';
import { verifySessionToken } from '@/lib/session-token';

export async function middleware(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl;

  // Add version parameter to overlay & map URLs server-side to prevent OBS caching
  if (pathname === '/overlay' || pathname === '/map' || pathname === '/low-bitrate') {
    const hasVersion = searchParams.has('v');

    if (!hasVersion) {
      const buildVersion = process.env.NEXT_PUBLIC_BUILD_VERSION || Date.now().toString();
      const url = request.nextUrl.clone();
      url.searchParams.set('v', buildVersion);
      return NextResponse.rewrite(url);
    }
  }

  // Skip authentication for public overlay pages after ?v= rewrite
  const publicRoutes = ['/overlay', '/map', '/low-bitrate'];
  if (publicRoutes.includes(pathname)) {
    return NextResponse.next();
  }

  // Check signed session cookie for protected dashboard routes
  if (pathname === '/' || pathname === '/settings') {
    const authToken = request.cookies.get('auth-token')?.value;
    const isValid = await verifySessionToken(authToken);

    if (!isValid) {
      return NextResponse.redirect(new URL('/login', request.url));
    }
  }

  return NextResponse.next();
}

// Keep API routes out of Edge Middleware so public polling (/api/get-settings, etc.)
// hits Vercel Edge CDN directly without doubling invocations or burning middleware CPU.
export const config = {
  matcher: ['/', '/settings', '/low-bitrate', '/overlay', '/map'],
};

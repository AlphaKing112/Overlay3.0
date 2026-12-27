import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { logKVUsage, stripSensitiveSettings, verifyAdminOrOverlayAuth } from '@/lib/api-auth';
import { validateEnvironment } from '@/lib/env-validator';
import { OverlayLogger } from '@/lib/logger';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

async function handleGET(request: NextRequest, isPrivileged: boolean) {
  let settings: any = null;
  const now = Date.now();

  // First check in-memory cache for fast reads within warm lambda instances (within 1.5s)
  const isCacheFresh =
    typeof globalThis !== 'undefined' &&
    globalThis.__cachedOverlaySettings &&
    now - (globalThis.__cachedOverlaySettingsTime || 0) < 1500;

  if (isCacheFresh) {
    settings = globalThis.__cachedOverlaySettings;
  } else {
    try {
      logKVUsage('read');
      const kvSettings = await kv.get('overlay_settings');
      if (kvSettings && typeof kvSettings === 'object') {
        settings = kvSettings;
        if (typeof globalThis !== 'undefined') {
          globalThis.__cachedOverlaySettings = settings;
          globalThis.__cachedOverlaySettingsTime = now;
        }
      }
    } catch (err: any) {
      OverlayLogger.warn('KV read failed in get-settings:', err);
      if (typeof globalThis !== 'undefined' && globalThis.__cachedOverlaySettings) {
        settings = globalThis.__cachedOverlaySettings;
      }
    }
  }

  const combinedSettings = {
    ...DEFAULT_OVERLAY_SETTINGS,
    ...(settings || {}),
  };

  // Strip OAuth tokens, passwords, webhook URLs, and API keys for unauthenticated requests
  const responsePayload = isPrivileged
    ? combinedSettings
    : stripSensitiveSettings(combinedSettings);

  const bodyJson = JSON.stringify(responsePayload);
  const etag = `"s-${isPrivileged ? 'p' : 'u'}-${createHash('sha1').update(bodyJson).digest('hex').slice(0, 16)}"`;

  // NEVER allow public CDN caching when returning sensitive fields
  const headers: Record<string, string> = isPrivileged
    ? {
        'Cache-Control': 'private, no-store, no-cache, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        'Vercel-CDN-Cache-Control': 'no-store',
        'Vary': 'Cookie, X-Overlay-Key',
        'ETag': etag,
        'Content-Type': 'application/json',
      }
    : {
        'Cache-Control': 'public, max-age=0, must-revalidate, s-maxage=4',
        'CDN-Cache-Control': 'public, max-age=0, must-revalidate, s-maxage=4',
        'Vercel-CDN-Cache-Control': 'public, max-age=0, must-revalidate, s-maxage=4',
        'Vary': 'Cookie, X-Overlay-Key',
        'ETag': etag,
        'Content-Type': 'application/json',
      };

  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch.includes(etag))) {
    return new NextResponse(null, { status: 304, headers });
  }

  return new NextResponse(bodyJson, { status: 200, headers });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const envValidation = validateEnvironment();
  if (!envValidation.isValid) {
    OverlayLogger.error('Environment validation failed', envValidation.missing);
    return new NextResponse('Server configuration error', { status: 500 });
  }

  const role = await verifyAdminOrOverlayAuth(request);
  return handleGET(request, role !== null);
}

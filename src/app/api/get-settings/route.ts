import { createHash } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { logKVUsage } from '@/lib/api-auth';
import { validateEnvironment } from '@/lib/env-validator';
import { OverlayLogger } from '@/lib/logger';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';
export const revalidate = 4;

async function handleGET(request: NextRequest) {
  let settings: any = null;
  const now = Date.now();
  
  // First check in-memory cache for fast reads within warm lambda instances (within 1.5s)
  const isCacheFresh = typeof globalThis !== 'undefined' && 
    globalThis.__cachedOverlaySettings && 
    (now - (globalThis.__cachedOverlaySettingsTime || 0) < 1500);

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
      // Fallback to memory cache if KV fails
      if (typeof globalThis !== 'undefined' && globalThis.__cachedOverlaySettings) {
        settings = globalThis.__cachedOverlaySettings;
      }
    }
  }

  const combinedSettings = {
    ...DEFAULT_OVERLAY_SETTINGS,
    ...(settings || {})
  };

  const bodyJson = JSON.stringify(combinedSettings);
  const etag = `"s-${createHash('sha1').update(bodyJson).digest('hex').slice(0, 16)}"`;
  const headers = {
    'Cache-Control': 'public, max-age=0, must-revalidate, s-maxage=4',
    'CDN-Cache-Control': 'public, max-age=0, must-revalidate, s-maxage=4',
    'Vercel-CDN-Cache-Control': 'public, max-age=0, must-revalidate, s-maxage=4',
    'ETag': etag,
    'Content-Type': 'application/json',
  };

  // Skip serializing/transferring ~15 KB body when client already has this exact revision
  const ifNoneMatch = request.headers.get('if-none-match');
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch.includes(etag))) {
    return new NextResponse(null, { status: 304, headers });
  }

  return new NextResponse(bodyJson, { status: 200, headers });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  // Validate environment (only KV storage is required)
  const envValidation = validateEnvironment();
  if (!envValidation.isValid) {
    OverlayLogger.error('Environment validation failed', envValidation.missing);
    return new NextResponse('Server configuration error', { status: 500 });
  }
  
  // Allow unauthenticated access for overlay (public access)
  // Authentication is only required for admin panel access
  return handleGET(request);
} 
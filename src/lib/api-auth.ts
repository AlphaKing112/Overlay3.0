// === 🔐 API AUTHENTICATION UTILITIES ===

import { cookies } from 'next/headers';
import { NextRequest } from 'next/server';
import {
  createSessionToken,
  getExpectedOverlayKey,
  timingSafeEqualStr,
  verifyOverlayKey,
  verifySessionToken,
} from '@/lib/session-token';

// Centralized admin secret configuration
export const ADMIN_SECRET = process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD;

export { createSessionToken, getExpectedOverlayKey, timingSafeEqualStr, verifyOverlayKey };

/**
 * Verify admin authentication using HMAC-signed HTTP-only cookie.
 */
export async function verifyAuth(): Promise<boolean> {
  const cookieStore = await cookies();
  const authToken = cookieStore.get('auth-token');
  if (!authToken?.value) {
    return false;
  }
  return verifySessionToken(authToken.value);
}

export type AuthRole = 'admin' | 'overlay' | null;

/**
 * Verify either an authenticated Admin session cookie OR a valid OBS Overlay key
 * passed via `X-Overlay-Key` header or `?key=` query parameter.
 */
export async function verifyAdminOrOverlayAuth(request?: NextRequest | Request): Promise<AuthRole> {
  if (await verifyAuth()) {
    return 'admin';
  }

  if (request) {
    const headerKey = request.headers.get('x-overlay-key');
    if (headerKey && (await verifyOverlayKey(headerKey))) {
      return 'overlay';
    }
    try {
      const url = new URL(request.url);
      const queryKey = url.searchParams.get('key');
      if (queryKey && (await verifyOverlayKey(queryKey))) {
        return 'overlay';
      }
    } catch {
      // ignore invalid URL
    }
  }

  return null;
}

// === 🛡️ IN-MEMORY LOGIN RATE LIMITER ===

interface LoginRateEntry {
  count: number;
  resetAt: number;
}

declare global {
  var __loginRateLimits: Map<string, LoginRateEntry> | undefined;
}

const loginRateLimits = globalThis.__loginRateLimits || new Map<string, LoginRateEntry>();
globalThis.__loginRateLimits = loginRateLimits;

export function getClientIpFromRequest(request: NextRequest | Request): string {
  const forwarded = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim();
  const realIp = (request.headers.get('x-real-ip') || '').trim();
  const raw = forwarded || realIp || 'unknown';
  // Normalize IPv6 to /64 prefix to reduce subnet-rotation brute force
  if (raw.includes(':')) {
    const parts = raw.split(':').slice(0, 4).join(':');
    return `v6:${parts}`;
  }
  return raw.slice(0, 64);
}

export function checkLoginRateLimit(ip: string, maxAttempts = 10, windowMs = 15 * 60 * 1000): {
  allowed: boolean;
  retryAfterSec: number;
} {
  const now = Date.now();
  const existing = loginRateLimits.get(ip);
  if (!existing || existing.resetAt <= now) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (existing.count >= maxAttempts) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordLoginFailure(ip: string, windowMs = 15 * 60 * 1000): void {
  const now = Date.now();
  if (loginRateLimits.size > 2000) {
    for (const [k, v] of loginRateLimits.entries()) {
      if (v.resetAt <= now) loginRateLimits.delete(k);
    }
  }
  const existing = loginRateLimits.get(ip);
  if (!existing || existing.resetAt <= now) {
    loginRateLimits.set(ip, { count: 1, resetAt: now + windowMs });
  } else {
    existing.count += 1;
  }
}

export function clearLoginFailures(ip: string): void {
  loginRateLimits.delete(ip);
}

// === 🔒 PUBLIC SETTINGS SANITIZER ===

export const SENSITIVE_SETTINGS_KEYS = [
  'twitchToken',
  'twitchBotToken',
  'streamElementsToken',
  'obsWebsocketPassword',
  'discordClipWebhookUrl',
  'discordPicWebhookUrl',
  'belaboxPublisherKey',
  'ristStatsUrl',
  'rtirlPullKey',
  'locationIqKey',
  'openWeatherKey',
  'pulsoidToken',
] as const;

/**
 * Strips all OAuth tokens, passwords, webhook URLs, and API keys from settings
 * before returning them to unauthenticated public callers.
 */
export function stripSensitiveSettings<T extends Record<string, any>>(settings: T): T {
  if (!settings || typeof settings !== 'object') return settings;
  const sanitized: Record<string, any> = { ...settings };
  for (const key of SENSITIVE_SETTINGS_KEYS) {
    if (key in sanitized) {
      sanitized[key] = '';
    }
  }
  return sanitized as T;
}

// === 📊 KV USAGE TRACKING ===

let kvReadCount = 0;
let kvWriteCount = 0;
let kvUsageStartTime = Date.now();

declare global {
  var kvUsageReset: number | undefined;
}

if (typeof global !== 'undefined' && !global.kvUsageReset) {
  global.kvUsageReset = Date.now();
  kvReadCount = 0;
  kvWriteCount = 0;
  kvUsageStartTime = Date.now();
}

export function logKVUsage(operation: 'read' | 'write') {
  if (operation === 'read') kvReadCount++;
  if (operation === 'write') kvWriteCount++;

  const total = kvReadCount + kvWriteCount;
  const hoursSinceStart = Math.max((Date.now() - kvUsageStartTime) / (1000 * 60 * 60), 1 / 3600);
  const readsPerHour = kvReadCount / hoursSinceStart;
  const writesPerHour = kvWriteCount / hoursSinceStart;

  if (total % 50 === 0) {
    console.log(
      `📊 KV Usage: ${kvReadCount} reads, ${kvWriteCount} writes (${total} total) | Rate: ${readsPerHour.toFixed(1)} reads/hr, ${writesPerHour.toFixed(1)} writes/hr`
    );

    if (readsPerHour > 1000 || writesPerHour > 1000) {
      console.warn(`⚠️  HIGH KV USAGE: ${readsPerHour.toFixed(1)} reads/hour, ${writesPerHour.toFixed(1)} writes/hour`);
    }
  }

  if (total % 1000 === 0) {
    const projectedReads = (kvReadCount / hoursSinceStart) * 24 * 30;
    const projectedWrites = (kvWriteCount / hoursSinceStart) * 24 * 30;

    if (projectedReads > 80000 || projectedWrites > 80000) {
      console.warn(
        `🚨 MONTHLY KV PROJECTION: ${projectedReads.toFixed(0)} reads, ${projectedWrites.toFixed(0)} writes (limit: 100,000 each)`
      );
    }
  }
}

// === 🔄 GENERIC API UTILITIES ===

export function withApiAuth<T extends unknown[]>(
  handler: (...args: T) => Promise<Response>
) {
  return async (...args: T): Promise<Response> => {
    const startTime = Date.now();

    try {
      const isAuthenticated = await verifyAuth();
      if (!isAuthenticated) {
        return new Response('Unauthorized', { status: 401 });
      }

      const result = await handler(...args);
      const executionTime = Date.now() - startTime;

      if (executionTime > 8000) {
        console.warn(`⚠️  SLOW FUNCTION: ${handler.name || 'Unknown'} took ${executionTime}ms (limit: 10s)`);
      }

      return result;
    } catch (error) {
      const executionTime = Date.now() - startTime;
      console.error(`❌ API Error in ${handler.name || 'Unknown'}:`, error);
      console.error(`⏱️  Execution time: ${executionTime}ms`);

      return new Response('Internal Server Error', { status: 500 });
    }
  };
}

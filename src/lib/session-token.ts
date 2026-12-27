// Edge-compatible (Web Crypto) HMAC-SHA256 session token & overlay key helpers.
// Safe to import in both Next.js Edge Middleware (middleware.ts) and Node.js API routes.

const SESSION_PREFIX = 'v1';

function getSigningSecret(): string | null {
  const secret = (
    process.env.SESSION_SECRET ||
    process.env.ADMIN_SECRET ||
    process.env.ADMIN_PASSWORD ||
    ''
  ).trim();
  return secret || null;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= viewA[i] ^ viewB[i];
  }
  return diff === 0;
}

/**
 * Create a signed, expiring session token for the `auth-token` cookie.
 * Format: v1.<expiresAtMs>.<nonceHex>.<hmacHex>
 */
export async function createSessionToken(ttlSeconds: number): Promise<string | null> {
  const secret = getSigningSecret();
  if (!secret) return null;

  const expiresAt = Date.now() + ttlSeconds * 1000;
  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = bytesToHex(nonceBytes);
  const payload = `${SESSION_PREFIX}.${expiresAt}.${nonce}`;
  const sig = await hmacSha256Hex(secret, payload);
  return `${payload}.${sig}`;
}

/**
 * Verify a signed `auth-token` cookie value. Fails closed if secret is unset or token is expired/tampered.
 */
export async function verifySessionToken(token: string | undefined | null): Promise<boolean> {
  if (!token || typeof token !== 'string') return false;
  const secret = getSigningSecret();
  if (!secret) return false;

  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [version, expStr, nonce, sig] = parts;
  if (version !== SESSION_PREFIX || !nonce || !sig) return false;

  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

  const payload = `${version}.${expStr}.${nonce}`;
  const expectedSig = await hmacSha256Hex(secret, payload);
  return timingSafeEqualStr(sig, expectedSig);
}

/**
 * Derives the OBS Overlay access key (uses OVERLAY_KEY env var if set, otherwise deterministically
 * derives a 32-char hex key via HMAC from the server signing secret so it works out-of-the-box).
 */
export async function getExpectedOverlayKey(): Promise<string | null> {
  const explicit = (process.env.OVERLAY_KEY || '').trim();
  if (explicit) return explicit;

  const secret = getSigningSecret();
  if (!secret) return null;

  const derived = await hmacSha256Hex(secret, 'overlay-browser-source-access-key-v1');
  return derived.slice(0, 32);
}

export async function verifyOverlayKey(candidate: string | undefined | null): Promise<boolean> {
  if (!candidate || typeof candidate !== 'string') return false;
  const expected = await getExpectedOverlayKey();
  if (!expected) return false;
  return timingSafeEqualStr(candidate.trim(), expected);
}

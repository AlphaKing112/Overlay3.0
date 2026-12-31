import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { isSafeExternalUrl } from '@/lib/ssrf';
import { loadLatestOverlaySettings } from '@/lib/server-settings-store';
import { API_KEYS } from '@/utils/overlay-constants';

import { parseBitrateStatsPayload } from '@/utils/api-utils';

export const dynamic = 'force-dynamic';

type TestProvider = 'rtirl' | 'locationiq' | 'openweathermap' | 'pulsoid' | 'belabox' | 'rist' | 'twitch';

async function fetchWithTimeout(url: string, init?: RequestInit, timeoutMs = 5000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request: NextRequest) {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const provider = String(body?.provider || '') as TestProvider;
    const rawValue = typeof body?.value === 'string' ? body.value.trim() : '';

    const settings = await loadLatestOverlaySettings();

    if (provider === 'rtirl') {
      const key = rawValue || (settings?.rtirlPullKey || API_KEYS.RTIRL || '').trim();
      if (!key) {
        return NextResponse.json({ success: false, message: 'Enter an RTIRL Pull Key first.' });
      }
      const res = await fetchWithTimeout(`https://rtirl.com/api/pull?key=${encodeURIComponent(key)}`);
      if (!res.ok) {
        return NextResponse.json({
          success: false,
          message: `❌ RealtimeIRL returned HTTP ${res.status} — double-check your Pull Key.`,
        });
      }
      const data = await res.json().catch(() => null);
      const lat = data?.location?.lat;
      const lon = data?.location?.lon;
      if (typeof lat === 'number' && typeof lon === 'number') {
        return NextResponse.json({
          success: true,
          message: `✅ Connected to RealtimeIRL! Live coordinates: ${lat.toFixed(4)}, ${lon.toFixed(4)}`,
        });
      }
      return NextResponse.json({
        success: true,
        message: '✅ Valid RTIRL Pull Key (app is currently offline / waiting for GPS coordinates).',
      });
    }

    if (provider === 'locationiq') {
      const key = rawValue || (settings?.locationIqKey || API_KEYS.LOCATIONIQ || '').trim();
      if (!key) {
        return NextResponse.json({ success: false, message: 'Enter a LocationIQ API Key first.' });
      }
      const res = await fetchWithTimeout(
        `https://us1.locationiq.com/v1/reverse.php?key=${encodeURIComponent(key)}&lat=40.758&lon=-73.9855&format=json&accept-language=en`
      );
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.error) {
        return NextResponse.json({
          success: false,
          message: `❌ LocationIQ rejected key (${data?.error || `HTTP ${res.status}`}).`,
        });
      }
      const place =
        data?.address?.neighbourhood ||
        data?.address?.suburb ||
        data?.address?.city ||
        data?.display_name?.split(',')?.[0] ||
        'Verified';
      return NextResponse.json({
        success: true,
        message: `✅ Valid LocationIQ API Key! Sample reverse lookup: ${place}`,
      });
    }

    if (provider === 'openweathermap') {
      const key = rawValue || (settings?.openWeatherKey || API_KEYS.OPENWEATHER || '').trim();
      if (!key) {
        return NextResponse.json({ success: false, message: 'Enter an OpenWeatherMap API Key first.' });
      }
      const res = await fetchWithTimeout(
        `https://api.openweathermap.org/data/2.5/weather?lat=40.758&lon=-73.9855&appid=${encodeURIComponent(key)}&units=metric`
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return NextResponse.json({
          success: false,
          message: `❌ OpenWeatherMap rejected key (${data?.message || `HTTP ${res.status}`}). Note: brand-new keys take ~15–60 min to activate.`,
        });
      }
      const temp = typeof data?.main?.temp === 'number' ? `${Math.round(data.main.temp)}°C` : '';
      const desc = typeof data?.weather?.[0]?.description === 'string' ? data.weather[0].description : '';
      return NextResponse.json({
        success: true,
        message: `✅ Valid OpenWeatherMap Key! Test sample: ${[temp, desc].filter(Boolean).join(', ') || 'OK'}`,
      });
    }

    if (provider === 'pulsoid') {
      const token = rawValue || (settings?.pulsoidToken || API_KEYS.PULSOID || '').trim();
      if (!token) {
        return NextResponse.json({ success: false, message: 'Enter a Pulsoid Token first.' });
      }
      const res = await fetchWithTimeout('https://dev.pulsoid.net/api/v1/data/heart_rate/latest', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 412) {
        return NextResponse.json({
          success: true,
          message: '✅ Valid Pulsoid Token! (Waiting for live heart rate monitor data.)',
        });
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        return NextResponse.json({
          success: false,
          message: `❌ Invalid or expired Pulsoid Token (HTTP ${res.status}).`,
        });
      }
      const bpm = data?.data?.heart_rate;
      return NextResponse.json({
        success: true,
        message: `✅ Valid Pulsoid Token!${typeof bpm === 'number' ? ` Current BPM: ${bpm}` : ''}`,
      });
    }

    if (provider === 'belabox') {
      const key = rawValue || (settings?.belaboxPublisherKey || '').trim();
      if (!key) {
        return NextResponse.json({ success: false, message: 'Enter a Belabox Publisher Key first.' });
      }
      const url = /^https?:\/\//i.test(key)
        ? key
        : `https://stats.srt.belabox.net/${encodeURIComponent(key)}`;
      if (!isSafeExternalUrl(url, { allowHttp: true })) {
        return NextResponse.json({
          success: false,
          message: '❌ Invalid or disallowed Belabox URL.',
        }, { status: 400 });
      }
      const res = await fetchWithTimeout(url, {
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      if (res.status === 404) {
        return NextResponse.json({
          success: true,
          message: '⏳ Belabox stats reached (404 right now — normal when your Belabox encoder is offline; verify key while live).',
        });
      }
      if (!res.ok) {
        return NextResponse.json({
          success: false,
          message: `❌ Belabox endpoint returned HTTP ${res.status}.`,
        });
      }
      const data = await res.json().catch(() => null);
      const pubCount = data?.publishers && typeof data.publishers === 'object'
        ? Object.keys(data.publishers).length
        : Array.isArray(data?.sessions)
        ? data.sessions.length
        : null;
      return NextResponse.json({
        success: true,
        message: `✅ Connected to Belabox stats!${pubCount !== null ? ` (${pubCount} active feed${pubCount === 1 ? '' : 's'})` : ''}`,
      });
    }

    if (provider === 'rist') {
      const rawUrl = rawValue || (settings?.ristStatsUrl || '').trim();
      if (!rawUrl) {
        return NextResponse.json({ success: false, message: 'Enter a RIST Stats URL first (e.g. http://127.0.0.1:4849/stats).' });
      }
      const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`;
      if (!isSafeExternalUrl(url, { allowHttp: true })) {
        return NextResponse.json({
          success: false,
          message: 'ℹ️ Local/LAN RIST URLs are tested directly from your PC browser (not from cloud servers).',
        }, { status: 400 });
      }
      const res = await fetchWithTimeout(url, {
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      if (res.status === 404) {
        return NextResponse.json({
          success: true,
          message: '⏳ RIST stats host reached (404 right now — normal if stream is offline; verify while live).',
        });
      }
      if (!res.ok) {
        return NextResponse.json({
          success: false,
          message: `❌ RIST stats endpoint returned HTTP ${res.status}.`,
        });
      }
      const text = await res.text();
      let payload: any;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { rawText: text, isRaw: true };
      }
      const parsed = parseBitrateStatsPayload(payload, settings?.ristStreamName || '', {
        multipath: settings?.ristMultipath !== false,
      });
      if (parsed) {
        const rttPart = parsed.rttMs !== undefined ? `, RTT ${parsed.rttMs} ms` : '';
        const linkPart = parsed.activeLinks ? `, ${parsed.activeLinks} link${parsed.activeLinks === 1 ? '' : 's'}` : '';
        return NextResponse.json({
          success: true,
          message: parsed.bitrateKbps > 0
            ? `✅ Connected to RIST stats! LIVE: ${parsed.bitrateKbps.toLocaleString()} kbps${rttPart}${linkPart}`
            : `✅ Connected to RIST stats endpoint! (Currently standby / 0 kbps)`,
        });
      }
      return NextResponse.json({
        success: true,
        message: '✅ Reached RIST stats URL (no active bitrate fields yet — start streaming to verify kbps).',
      });
    }

    if (provider === 'twitch') {
      const token = (settings?.twitchToken || '').trim();
      const configuredClientId = (rawValue || settings?.twitchClientId || API_KEYS.TWITCH_CLIENT_ID || '').trim();
      if (!token) {
        return NextResponse.json({
          success: false,
          message: 'Not logged into Twitch yet — click Twitch Login in the header.',
        });
      }
      const res = await fetchWithTimeout('https://api.twitch.tv/oauth2/validate', {
        headers: { Authorization: `OAuth ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.client_id) {
        return NextResponse.json({
          success: false,
          message: `❌ Twitch token is expired or invalid (HTTP ${res.status}) — click Twitch Login to reconnect.`,
        });
      }
      if (configuredClientId && data.client_id !== configuredClientId) {
        return NextResponse.json({
          success: false,
          message: `⚠️ Token is valid for @${data.login}, but Client ID Override ("${configuredClientId}") mismatches your token's Client ID ("${data.client_id}") — reset the override!`,
        });
      }
      return NextResponse.json({
        success: true,
        message: `✅ Valid Twitch Login token for @${data.login} (Client ID matched: ${data.client_id})`,
      });
    }

    return NextResponse.json({ success: false, message: 'Unknown provider.' }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        message: `❌ Test failed: ${err instanceof Error ? err.message : 'Request timed out'}`,
      },
      { status: 500 }
    );
  }
}

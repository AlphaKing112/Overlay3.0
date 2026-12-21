import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { applyCountdownAction } from '@/lib/countdown-helper';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import { OverlayLogger } from '@/lib/logger';
import { OverlaySettings } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { count, token, eventId, clientDate, username } = body;

    if (typeof count !== 'number' || count <= 0 || typeof token !== 'string' || !token) {
      return NextResponse.json({ error: 'Invalid input parameters' }, { status: 400 });
    }

    // Server-side deduplication check using Vercel KV
    if (eventId && typeof eventId === 'string') {
      const kvKey = `processed_sub_event:${eventId}`;
      // Set key with NX (only if not exists) and EX (expire in 10 seconds)
      const result = await kv.set(kvKey, '1', { nx: true, ex: 10 });
      if (result === null) {
        OverlayLogger.overlay(`Server-side duplicate sub event ignored: ${eventId}`);
        return NextResponse.json({ success: true, message: 'Duplicate event already processed' });
      }
    }

    const currentSettings = await loadLatestOverlaySettings();
    if (!currentSettings) {
      return NextResponse.json({ error: 'Settings not initialized' }, { status: 404 });
    }

    // Security check: Verify token matches the configured StreamElements token
    if (!currentSettings.streamElementsToken || currentSettings.streamElementsToken !== token) {
      OverlayLogger.warn('record-sub rejected: token mismatch or StreamElements not configured');
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Reset daily sub count if it's a new day
    let newDailySubCurrent = currentSettings.dailySubCurrent || 0;
    let newDailyLastReset = currentSettings.dailySubLastReset || '';
    
    // clientDate is the streamer's local date string (e.g., '2026-07-05')
    if (clientDate && typeof clientDate === 'string') {
       if (newDailyLastReset !== clientDate) {
          // New day detected! Reset daily subs.
          newDailySubCurrent = 0;
          newDailyLastReset = clientDate;
          OverlayLogger.overlay(`Daily sub goal reset for new day: ${clientDate}`);
       }
    }

    // Increment sub goals
    let updatedSettings: OverlaySettings = {
      ...currentSettings,
      totalSubCurrent: (currentSettings.totalSubCurrent || 0) + count,
      dailySubCurrent: newDailySubCurrent + count,
      dailySubLastReset: newDailyLastReset
    };

    let countdownState = null;
    let countdownAddedSeconds = 0;
    const perSubSec = typeof updatedSettings.countdownSubSeconds === 'number' ? updatedSettings.countdownSubSeconds : 60;
    if (updatedSettings.showCountdown && updatedSettings.countdownAddOnSub !== false && perSubSec > 0) {
      countdownAddedSeconds = Math.round(count * perSubSec);
      if (countdownAddedSeconds > 0) {
        countdownState = applyCountdownAction(updatedSettings, {
          type: 'add',
          seconds: countdownAddedSeconds,
          source: 'sub',
          username: typeof username === 'string' && username.trim() ? username.trim() : undefined,
          label: count > 1 ? `${count} Subs` : 'Sub',
          eventId: typeof eventId === 'string' ? `sub:${eventId}` : undefined,
        });
        updatedSettings = { ...updatedSettings, ...countdownState };
      }
    }

    await persistOverlaySettings(updatedSettings);

    OverlayLogger.overlay(`Successfully recorded ${count} sub(s). Total: ${updatedSettings.totalSubCurrent}, Daily: ${updatedSettings.dailySubCurrent}${countdownAddedSeconds > 0 ? `, Countdown +${countdownAddedSeconds}s` : ''}`);

    return NextResponse.json({
      success: true,
      totalSubCurrent: updatedSettings.totalSubCurrent,
      dailySubCurrent: updatedSettings.dailySubCurrent,
      countdownState,
      countdownAddedSeconds,
    });
  } catch (error) {
    OverlayLogger.error(`Error recording sub (Status: 500):`, error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

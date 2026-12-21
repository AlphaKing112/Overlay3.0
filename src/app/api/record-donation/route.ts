import { NextRequest, NextResponse } from 'next/server';
import { kv } from '@vercel/kv';
import { applyCountdownAction, computeDonationAddedSeconds } from '@/lib/countdown-helper';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import { OverlayLogger } from '@/lib/logger';
import { OverlaySettings } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { amount, token, eventId, clientDate, username, sourceType } = body;

    if (typeof amount !== 'number' || amount <= 0 || typeof token !== 'string' || !token) {
      return NextResponse.json({ error: 'Invalid input parameters' }, { status: 400 });
    }

    // Server-side deduplication check using Vercel KV
    if (eventId && typeof eventId === 'string') {
      const kvKey = `processed_se_event:${eventId}`;
      // Set key with NX (only if not exists) and EX (expire in 10 seconds)
      const result = await kv.set(kvKey, '1', { nx: true, ex: 10 });
      if (result === null) {
        OverlayLogger.overlay(`Server-side duplicate event ignored: ${eventId}`);
        return NextResponse.json({ success: true, message: 'Duplicate event already processed' });
      }
    }

    const currentSettings = await loadLatestOverlaySettings();
    if (!currentSettings) {
      return NextResponse.json({ error: 'Settings not initialized' }, { status: 404 });
    }

    // Security check: Verify token matches the configured StreamElements token
    if (!currentSettings.streamElementsToken || currentSettings.streamElementsToken !== token) {
      OverlayLogger.warn(`record-donation rejected: token mismatch or StreamElements not configured (sent ${token?.slice(0, 20)}... expected ${currentSettings.streamElementsToken?.slice(0, 20)}...)`);
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Increment current amount for all active donation goals
    const updatedGoals = (currentSettings.donationGoals ?? []).map(g => ({
      ...g,
      current: g.current + amount,
      lastTriggered: Date.now()
    }));

    // Reset daily tip count if it's a new day
    let newDailyTipCurrent = currentSettings.dailyTipCurrent || 0;
    let newDailyTipLastReset = currentSettings.dailyTipLastReset || '';
    
    if (clientDate && typeof clientDate === 'string') {
       if (newDailyTipLastReset !== clientDate) {
          // New day detected! Reset daily tips.
          newDailyTipCurrent = 0;
          newDailyTipLastReset = clientDate;
          OverlayLogger.overlay(`Daily tip goal reset for new day: ${clientDate}`);
       }
    }

    let updatedSettings: OverlaySettings = {
      ...currentSettings,
      donationGoals: updatedGoals,
      totalTipCurrent: (currentSettings.totalTipCurrent || 0) + amount,
      dailyTipCurrent: newDailyTipCurrent + amount,
      dailyTipLastReset: newDailyTipLastReset
    };

    // Only pure tips / cheers add donation countdown time (subscriptions are handled by record-sub)
    let countdownState = null;
    let countdownAddedSeconds = 0;
    if (sourceType !== 'sub') {
      countdownAddedSeconds = computeDonationAddedSeconds(updatedSettings, amount);
      if (countdownAddedSeconds > 0) {
        const cleanAmount = `$${amount % 1 === 0 ? amount.toFixed(0) : amount.toFixed(2)}`;
        countdownState = applyCountdownAction(updatedSettings, {
          type: 'add',
          seconds: countdownAddedSeconds,
          source: sourceType === 'cheer' ? 'cheer' : 'donation',
          username: typeof username === 'string' && username.trim() ? username.trim() : undefined,
          label: sourceType === 'cheer' ? `${Math.round(amount * 100)} Bits` : cleanAmount,
          eventId: typeof eventId === 'string' ? `dono:${eventId}` : undefined,
        });
        updatedSettings = { ...updatedSettings, ...countdownState };
      }
    }

    await persistOverlaySettings(updatedSettings);

    OverlayLogger.overlay(`Successfully recorded $${amount} donation from StreamElements${countdownAddedSeconds > 0 ? ` (Countdown +${countdownAddedSeconds}s)` : ''}`);

    return NextResponse.json({
      success: true,
      donationGoals: updatedGoals,
      countdownState,
      countdownAddedSeconds,
    });
  } catch (error) {
    OverlayLogger.error(`Error recording donation (Status: 500):`, error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}

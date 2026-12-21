import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { applyCountdownAction, CountdownAction } from '@/lib/countdown-helper';
import { loadLatestOverlaySettings, persistOverlaySettings } from '@/lib/server-settings-store';
import { OverlayLogger } from '@/lib/logger';
import { DEFAULT_OVERLAY_SETTINGS, OverlaySettings } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const isAuthenticated = await verifyAuth();
  if (!isAuthenticated) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const { action, seconds, source, username, label, startSeconds } = body || {};

    let parsedAction: CountdownAction | null = null;
    if (action === 'start') {
      parsedAction = { type: 'start' };
    } else if (action === 'pause') {
      parsedAction = { type: 'pause' };
    } else if (action === 'reset') {
      parsedAction = {
        type: 'reset',
        ...(typeof startSeconds === 'number' && Number.isFinite(startSeconds) ? { startSeconds } : {}),
      };
    } else if (action === 'add' && typeof seconds === 'number' && Number.isFinite(seconds) && Math.round(seconds) !== 0) {
      const validSource =
        source === 'sub' || source === 'donation' || source === 'cheer' || source === 'manual' ? source : 'manual';
      parsedAction = {
        type: 'add',
        seconds: Math.max(-86400, Math.min(86400, Math.round(seconds))),
        source: validSource,
        ...(typeof username === 'string' && username.trim() ? { username: username.trim() } : {}),
        ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}),
      };
    }

    if (!parsedAction) {
      return NextResponse.json({ error: 'Invalid countdown action or parameters' }, { status: 400 });
    }

    const existing = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    const patch = applyCountdownAction(existing, parsedAction);
    const updatedSettings: OverlaySettings = {
      ...existing,
      ...patch,
    };

    await persistOverlaySettings(updatedSettings);

    return NextResponse.json({
      success: true,
      countdownState: patch,
    });
  } catch (err) {
    OverlayLogger.error('Error in /api/countdown:', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}


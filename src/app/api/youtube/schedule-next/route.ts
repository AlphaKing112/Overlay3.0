import { NextRequest, NextResponse } from 'next/server';
import { verifyAuth } from '@/lib/api-auth';
import { loadLatestOverlaySettings, patchLatestOverlaySettings } from '@/lib/server-settings-store';
import {
  createAndBindScheduledYoutubeStream,
  deleteScheduledYoutubeBroadcast,
  getValidYoutubeAccessToken,
  resolveFormattedYoutubeScheduleTitle,
  updateExistingYoutubeBroadcastSettings,
} from '@/lib/youtube-oauth';
import { normalizeYoutubeTitleReplacements } from '@/lib/youtube-title-transform';
import { DEFAULT_OVERLAY_SETTINGS } from '@/types/settings';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };

    if (!settings.youtubeConnected) {
      return NextResponse.json(
        { success: false, error: 'YouTube account is not connected yet.' },
        { status: 400 }
      );
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      await patchLatestOverlaySettings({
        ...(tokenResult.invalidGrant ? { youtubeConnected: false } : {}),
        youtubeLastSyncStatus: `⚠️ ${tokenResult.error}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, error: tokenResult.error, invalidGrant: Boolean(tokenResult.invalidGrant) },
        { status: 401 }
      );
    }

    const effectiveReplacements = Array.isArray(body?.replacements)
      ? normalizeYoutubeTitleReplacements(body.replacements)
      : settings.youtubeTitleReplacements;

    const titleCaseMode =
      body?.titleCaseMode === 'title_case' ||
      body?.titleCaseMode === 'sentence_case' ||
      body?.titleCaseMode === 'as_is'
        ? body.titleCaseMode
        : settings.youtubeTitleCaseMode || 'title_case';

    const stripMentionsAndCommands =
      typeof body?.stripMentionsAndCommands === 'boolean'
        ? body.stripMentionsAndCommands
        : settings.youtubeStripMentionsAndCommands ?? true;

    const privacy =
      body?.privacyStatus === 'public' ||
      body?.privacyStatus === 'unlisted' ||
      body?.privacyStatus === 'private'
        ? body.privacyStatus
        : settings.youtubeSchedulePrivacy || 'public';

    const latency =
      body?.latencyPreference === 'normal' ||
      body?.latencyPreference === 'low' ||
      body?.latencyPreference === 'ultraLow'
        ? body.latencyPreference
        : settings.youtubeScheduleLatency || 'low';

    const preferredStreamId =
      typeof body?.streamId === 'string' && body.streamId.trim()
        ? body.streamId.trim()
        : settings.youtubeScheduleStreamId || undefined;

    const scheduleDescription =
      typeof body?.description === 'string'
        ? body.description.slice(0, 5000)
        : settings.youtubeScheduleDescription || '';

    const effectiveSettings = {
      ...settings,
      youtubeTitleReplacements: effectiveReplacements,
      youtubeTitleCaseMode: titleCaseMode,
      youtubeStripMentionsAndCommands: stripMentionsAndCommands,
      youtubeSchedulePrivacy: privacy,
      youtubeScheduleLatency: latency,
      youtubeScheduleStreamId: preferredStreamId || '',
      youtubeScheduleDescription: scheduleDescription,
    };

    const resolvedTitle =
      typeof body?.title === 'string' && body.title.trim()
        ? body.title.trim()
        : await resolveFormattedYoutubeScheduleTitle(effectiveSettings);

    const created = await createAndBindScheduledYoutubeStream(tokenResult.accessToken, {
      title: resolvedTitle,
      description: scheduleDescription,
      privacyStatus: privacy,
      latencyPreference: latency,
      preferredStreamId,
    });

    if (!created.success) {
      await patchLatestOverlaySettings({
        youtubeTitleReplacements: effectiveReplacements,
        youtubeTitleCaseMode: titleCaseMode,
        youtubeStripMentionsAndCommands: stripMentionsAndCommands,
        youtubeSchedulePrivacy: privacy,
        youtubeScheduleLatency: latency,
        youtubeScheduleStreamId: preferredStreamId || '',
        youtubeScheduleDescription: scheduleDescription,
        youtubeLastSyncStatus: `❌ ${created.error || 'Could not schedule stream'}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, stillLive: Boolean(created.stillLive), error: created.error },
        { status: created.stillLive ? 409 : 400 }
      );
    }

    const statusMsg =
      created.message || `📅 Scheduled next stream ("${created.title}")`;

    await patchLatestOverlaySettings({
      youtubeTitleReplacements: effectiveReplacements,
      youtubeTitleCaseMode: titleCaseMode,
      youtubeStripMentionsAndCommands: stripMentionsAndCommands,
      youtubeSchedulePrivacy: privacy,
      youtubeScheduleLatency: latency,
      youtubeScheduleStreamId: preferredStreamId || '',
      youtubeScheduleDescription: scheduleDescription,
      youtubeLastSyncedBroadcastId: created.broadcastId || settings.youtubeLastSyncedBroadcastId,
      youtubeLastSyncedTitle: created.title || settings.youtubeLastSyncedTitle,
      youtubeLastSyncedAt: Date.now(),
      youtubeLastSyncStatus: statusMsg,
    });

    return NextResponse.json({
      success: true,
      alreadyScheduled: Boolean(created.alreadyScheduled),
      broadcastId: created.broadcastId,
      title: created.title,
      streamId: created.streamId,
      streamTitle: created.streamTitle,
      privacyStatus: created.privacyStatus,
      lifeCycleStatus: created.lifeCycleStatus || 'ready',
      watchUrl: created.watchUrl,
      studioUrl: created.studioUrl,
      message: statusMsg,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Unexpected schedule error' },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const queryId = request.nextUrl.searchParams.get('broadcastId');
    const preferredId =
      typeof body?.broadcastId === 'string' && body.broadcastId.trim()
        ? body.broadcastId.trim()
        : queryId?.trim() || undefined;

    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };
    if (!settings.youtubeConnected) {
      return NextResponse.json(
        { success: false, error: 'YouTube account is not connected yet.' },
        { status: 400 }
      );
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      await patchLatestOverlaySettings({
        ...(tokenResult.invalidGrant ? { youtubeConnected: false } : {}),
        youtubeLastSyncStatus: `⚠️ ${tokenResult.error}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, error: tokenResult.error, invalidGrant: Boolean(tokenResult.invalidGrant) },
        { status: 401 }
      );
    }

    const deleted = await deleteScheduledYoutubeBroadcast(tokenResult.accessToken, preferredId);
    if (!deleted.success) {
      const msg = deleted.error || 'Could not delete scheduled YouTube stream';
      await patchLatestOverlaySettings({
        youtubeLastSyncStatus: `${deleted.noBroadcast ? 'ℹ️' : '❌'} ${msg}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        {
          success: false,
          noBroadcast: Boolean(deleted.noBroadcast),
          stillLive: Boolean(deleted.stillLive),
          error: msg,
        },
        { status: deleted.stillLive ? 409 : deleted.noBroadcast ? 404 : 400 }
      );
    }

    const nextStatusMsg = deleted.message || '🗑️ Deleted scheduled YouTube stream';
    // Clear live tracking & keep idempotency marker so status polling does not immediately re-create a deleted schedule
    const dedupMarker =
      settings.youtubeLastKnownLiveBroadcastId ||
      settings.youtubeLastAutoScheduledFromBroadcastId ||
      deleted.broadcastId ||
      '';

    await patchLatestOverlaySettings({
      youtubeLastKnownLiveBroadcastId: '',
      youtubeLastSyncedBroadcastId: '',
      youtubeLastAutoScheduledFromBroadcastId: dedupMarker,
      youtubeLastSyncedAt: Date.now(),
      youtubeLastSyncStatus: nextStatusMsg,
    });

    return NextResponse.json({
      success: true,
      broadcastId: deleted.broadcastId,
      title: deleted.title,
      message: nextStatusMsg,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Unexpected delete schedule error' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const settings = (await loadLatestOverlaySettings()) || { ...DEFAULT_OVERLAY_SETTINGS };

    const privacy =
      body?.privacyStatus === 'public' ||
      body?.privacyStatus === 'unlisted' ||
      body?.privacyStatus === 'private'
        ? body.privacyStatus
        : undefined;

    const latency =
      body?.latencyPreference === 'normal' ||
      body?.latencyPreference === 'low' ||
      body?.latencyPreference === 'ultraLow'
        ? body.latencyPreference
        : undefined;

    const description =
      typeof body?.description === 'string'
        ? body.description.slice(0, 5000)
        : undefined;

    const preferredBroadcastId =
      typeof body?.broadcastId === 'string' && body.broadcastId.trim()
        ? body.broadcastId.trim()
        : undefined;

    if (privacy === undefined && latency === undefined && description === undefined) {
      return NextResponse.json(
        { success: false, error: 'Provide at least one field to update (privacyStatus, latencyPreference, or description).' },
        { status: 400 }
      );
    }

    const settingsPatch: Record<string, unknown> = {
      ...(privacy !== undefined ? { youtubeSchedulePrivacy: privacy } : {}),
      ...(latency !== undefined ? { youtubeScheduleLatency: latency } : {}),
      ...(description !== undefined ? { youtubeScheduleDescription: description } : {}),
    };

    if (!settings.youtubeConnected) {
      await patchLatestOverlaySettings(settingsPatch);
      return NextResponse.json({
        success: true,
        updated: false,
        noBroadcast: true,
        message: 'Saved for future streams (YouTube account is not connected).',
      });
    }

    const tokenResult = await getValidYoutubeAccessToken();
    if ('error' in tokenResult) {
      await patchLatestOverlaySettings({
        ...settingsPatch,
        ...(tokenResult.invalidGrant ? { youtubeConnected: false } : {}),
        youtubeLastSyncStatus: `⚠️ ${tokenResult.error}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json(
        { success: false, error: tokenResult.error, invalidGrant: Boolean(tokenResult.invalidGrant) },
        { status: 401 }
      );
    }

    const result = await updateExistingYoutubeBroadcastSettings(tokenResult.accessToken, {
      privacyStatus: privacy,
      latencyPreference: latency,
      description,
      preferredBroadcastId,
    });

    if (!result.success) {
      const msg = result.error || 'Could not update existing YouTube broadcast';
      await patchLatestOverlaySettings({
        ...settingsPatch,
        youtubeLastSyncStatus: `❌ ${msg}`,
        youtubeLastSyncedAt: Date.now(),
      });
      return NextResponse.json({ success: false, error: msg }, { status: 502 });
    }

    await patchLatestOverlaySettings({
      ...settingsPatch,
      ...(result.updated
        ? {
            youtubeLastSyncStatus: result.message || settings.youtubeLastSyncStatus,
            youtubeLastSyncedAt: Date.now(),
          }
        : {}),
    });

    return NextResponse.json({
      success: true,
      updated: Boolean(result.updated),
      quotaSkipped: Boolean(result.quotaSkipped),
      noBroadcast: Boolean(result.noBroadcast),
      broadcastId: result.broadcastId,
      title: result.title,
      lifeCycleStatus: result.lifeCycleStatus,
      privacyStatus: result.privacyStatus,
      latencyPreference: result.latencyPreference,
      updatedFields: result.updatedFields || [],
      skippedFields: result.skippedFields || [],
      message: result.message,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : 'Unexpected broadcast update error' },
      { status: 500 }
    );
  }
}

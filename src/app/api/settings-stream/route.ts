import { NextRequest } from 'next/server';
import { kv } from '@vercel/kv';
import { stripSensitiveSettings, verifyAdminOrOverlayAuth, verifyAuth } from '@/lib/api-auth';
import { addConnection, removeConnection, getConnectionInfo, connections } from '@/lib/settings-broadcast';

export const dynamic = 'force-dynamic';
export const maxDuration = 25;

// === 📡 SERVER-SENT EVENTS STREAM ===
export async function GET(request: NextRequest): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.get('status') === 'check') {
    const isAdmin = await verifyAuth();
    if (!isAdmin) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const connectionInfo = getConnectionInfo();
    return Response.json({
      connections: connectionInfo.count,
      ids: connectionInfo.ids,
      timestamp: Date.now(),
    });
  }

  const role = await verifyAdminOrOverlayAuth(request);
  const isPrivileged = role !== null;
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      let lastModified = 0;
      const connectionId = `sse_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;

      addConnection(controller, connectionId, isPrivileged);

      const sendSSE = (data: string) => {
        try {
          if (connections.has(connectionId)) {
            controller.enqueue(encoder.encode(`data: ${data}\n\n`));
          }
        } catch {
          removeConnection(connectionId);
        }
      };

      const checkForUpdates = async () => {
        try {
          const now = Date.now();
          const kvModified = await kv.get('overlay_settings_modified');
          const currentModified = (kvModified as number) || 0;

          if (currentModified > lastModified || !lastModified) {
            const cachedModified =
              typeof globalThis !== 'undefined' ? (globalThis as any).__cachedOverlayModifiedTime : 0;
            const cachedSettings =
              typeof globalThis !== 'undefined' ? (globalThis as any).__cachedOverlaySettings : null;
            const kvSettings =
              cachedSettings && currentModified && cachedModified === currentModified
                ? cachedSettings
                : await kv.get('overlay_settings');
            if (kvSettings && typeof kvSettings === 'object') {
              const settings = kvSettings as Record<string, any>;
              lastModified = currentModified || now;
              if (typeof globalThis !== 'undefined') {
                globalThis.__cachedOverlaySettings = settings;
                globalThis.__cachedOverlaySettingsTime = now;
                globalThis.__cachedOverlayModifiedTime = lastModified;
              }
              const payload = isPrivileged ? settings : stripSensitiveSettings(settings);
              const settingsUpdate = {
                ...payload,
                type: 'settings_update',
                timestamp: lastModified,
              };
              sendSSE(JSON.stringify(settingsUpdate));
            }
          }
        } catch {}
      };

      sendSSE(JSON.stringify({ type: 'connected', timestamp: Date.now() }));
      setTimeout(checkForUpdates, 100);

      const heartbeatInterval = setInterval(() => {
        try {
          if (connections.has(connectionId)) {
            controller.enqueue(encoder.encode(': heartbeat\n\n'));
          }
        } catch {}
      }, 15000);

      const graceTimeout = setTimeout(() => {
        clearInterval(interval);
        clearInterval(heartbeatInterval);
        removeConnection(connectionId);
        try {
          controller.close();
        } catch {}
      }, 20000);

      const interval = setInterval(checkForUpdates, 10000);

      request.signal.addEventListener('abort', () => {
        clearInterval(interval);
        clearInterval(heartbeatInterval);
        clearTimeout(graceTimeout);
        removeConnection(connectionId);
        try {
          controller.close();
        } catch {}
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-cache, no-store',
      'Connection': 'keep-alive',
    },
  });
}

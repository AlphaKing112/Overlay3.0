import { OverlaySettings, SettingsUpdateMessage } from '@/types/settings';
import { stripSensitiveSettings } from '@/lib/api-auth';

interface ConnectionInfo {
  controller: ReadableStreamDefaultController;
  id: string;
  connectedAt: number;
  privileged: boolean;
}

declare global {
  var __sseConnections: Map<string, ConnectionInfo> | undefined;
}

const connections = globalThis.__sseConnections || new Map<string, ConnectionInfo>();
globalThis.__sseConnections = connections;

export { connections };

export function addConnection(
  controller: ReadableStreamDefaultController,
  id?: string,
  privileged = false
): string {
  const connectionId = id || `conn_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  connections.set(connectionId, {
    controller,
    id: connectionId,
    connectedAt: Date.now(),
    privileged,
  });

  if (process.env.NODE_ENV === 'development' && connections.size <= 5) {
    console.log(`[BROADCAST] Added connection ${connectionId}, total: ${connections.size}`);
  }
  return connectionId;
}

export function removeConnection(connectionId: string) {
  const removed = connections.delete(connectionId);

  if (process.env.NODE_ENV === 'development' && connections.size <= 5) {
    console.log(`[BROADCAST] Removed connection ${connectionId}, success: ${removed}, remaining: ${connections.size}`);
  }
}

export function getConnectionCount(): number {
  return connections.size;
}

export function getConnectionInfo(): { count: number; ids: string[] } {
  return {
    count: connections.size,
    ids: Array.from(connections.keys()),
  };
}

export async function broadcastSettings(settings: OverlaySettings) {
  const encoder = new TextEncoder();
  const timestamp = Date.now();
  const privilegedData = JSON.stringify({
    ...settings,
    timestamp,
    type: 'settings_update',
  } as SettingsUpdateMessage & OverlaySettings);
  const publicData = JSON.stringify({
    ...stripSensitiveSettings(settings as Record<string, any>),
    timestamp,
    type: 'settings_update',
  });

  if (process.env.NODE_ENV === 'development') {
    console.log(`[BROADCAST] Starting broadcast to ${connections.size} connected clients`);
  }

  if (connections.size === 0) {
    if (process.env.NODE_ENV === 'development') {
      console.warn(`[BROADCAST] ⚠️  No active SSE connections! Settings will be available on next overlay poll.`);
    }
    return { success: true, reason: 'no_connections_but_saved' };
  }

  let successCount = 0;
  let failureCount = 0;
  const deadConnections: string[] = [];

  connections.forEach((connectionInfo, connectionId) => {
    try {
      const payload = connectionInfo.privileged ? privilegedData : publicData;
      connectionInfo.controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      successCount++;
    } catch (error) {
      deadConnections.push(connectionId);
      failureCount++;
      console.log(`[BROADCAST] ❌ Dead connection ${connectionId}:`, error);
    }
  });

  deadConnections.forEach((connectionId) => {
    connections.delete(connectionId);
  });

  return {
    success: successCount > 0,
    successCount,
    failureCount,
    activeConnections: connections.size,
  };
}

export function sendHeartbeat() {
  const encoder = new TextEncoder();
  const heartbeatData = {
    type: 'heartbeat',
    timestamp: Date.now(),
  };
  const data = JSON.stringify(heartbeatData);

  const deadConnections: string[] = [];

  connections.forEach((connectionInfo, connectionId) => {
    try {
      connectionInfo.controller.enqueue(encoder.encode(`data: ${data}\n\n`));
    } catch {
      deadConnections.push(connectionId);
    }
  });

  deadConnections.forEach((connectionId) => {
    connections.delete(connectionId);
  });
}

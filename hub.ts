import { DurableObject } from 'cloudflare:workers';
import { Env, WsClientMessage } from './types';

interface SocketAttachment {
  userId: string;
  username: string;
  displayName: string;
  avatarColor: string;
}

/**
 * UserHub Durable Object (SQLite-backed for Cloudflare Free Plan).
 * Uses the WebSocket Hibernation API so idle connected clients do not consume GB-s compute duration.
 * Handles:
 *  - Online / offline presence broadcasts
 *  - Real-time 1:1 message delivery, read receipts, and message deletions
 *  - 1:1 WebRTC audio/video signaling (SDP offers/answers, ICE candidates, ring/accept/reject/end)
 *
 * Strictly zero media bytes or recordings pass through this object.
 */
export class UserHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  private getSocketsByUser(userId: string): WebSocket[] {
    return this.ctx.getWebSockets(userId);
  }

  private getOnlineUserIds(): string[] {
    const ids = new Set<string>();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as SocketAttachment | null;
      if (meta?.userId) {
        ids.add(meta.userId);
      }
    }
    return Array.from(ids);
  }

  private sendToUser(userId: string, payload: unknown): number {
    const sockets = this.getSocketsByUser(userId);
    if (sockets.length === 0) return 0;
    const raw = JSON.stringify(payload);
    let sent = 0;
    for (const ws of sockets) {
      try {
        ws.send(raw);
        sent++;
      } catch {
        // Stale socket; close event will clean up
      }
    }
    return sent;
  }

  private broadcastAll(payload: unknown, excludeUserId?: string): void {
    const raw = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() as SocketAttachment | null;
      if (excludeUserId && meta?.userId === excludeUserId) continue;
      try {
        ws.send(raw);
      } catch {
        // Ignore broken sockets
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal HTTP endpoint for Worker API to push real-time events to connected users
    if (url.pathname === '/internal/push' && request.method === 'POST') {
      const body = (await request.json()) as {
        userIds: string[];
        event: unknown;
      };
      let deliveredCount = 0;
      for (const uid of body.userIds || []) {
        deliveredCount += this.sendToUser(uid, body.event);
      }
      return Response.json({ ok: true, deliveredSockets: deliveredCount });
    }

    // Internal endpoint to query online users
    if (url.pathname === '/internal/presence' && request.method === 'GET') {
      return Response.json({ onlineUserIds: this.getOnlineUserIds() });
    }

    // WebSocket upgrade from authenticated Worker route
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }

    const userId = request.headers.get('X-User-Id');
    const username = request.headers.get('X-Username') || '';
    const displayName = request.headers.get('X-Display-Name') || '';
    const avatarColor = request.headers.get('X-Avatar-Color') || '#2563EB';

    if (!userId) {
      return new Response('Missing authenticated user header', { status: 401 });
    }

    const wasOnline = this.getSocketsByUser(userId).length > 0;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Tag the socket with userId so getWebSockets(userId) is fast and works across hibernation
    this.ctx.acceptWebSocket(server, [userId]);
    const attachment: SocketAttachment = {
      userId,
      username,
      displayName,
      avatarColor,
    };
    server.serializeAttachment(attachment);

    // Send initial online user snapshot to newly connected client
    try {
      server.send(
        JSON.stringify({
          type: 'presence:snapshot',
          onlineUserIds: this.getOnlineUserIds(),
        })
      );
    } catch {
      // Ignore
    }

    // Notify other users if this user just came online
    if (!wasOnline) {
      this.broadcastAll(
        {
          type: 'presence:update',
          userId,
          online: true,
          lastSeenAt: new Date().toISOString(),
        },
        userId
      );
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    if (message.length > 64 * 1024) return; // Guard against oversized signaling frames

    const meta = ws.deserializeAttachment() as SocketAttachment | null;
    if (!meta?.userId) return;

    let data: WsClientMessage;
    try {
      data = JSON.parse(message) as WsClientMessage;
    } catch {
      return;
    }

    switch (data.type) {
      case 'ping': {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        break;
      }

      case 'presence:query': {
        const onlineSet = new Set(this.getOnlineUserIds());
        const result: Record<string, boolean> = {};
        if (Array.isArray(data.userIds)) {
          for (const id of data.userIds.slice(0, 100)) {
            if (typeof id === 'string') {
              result[id] = onlineSet.has(id);
            }
          }
        }
        ws.send(JSON.stringify({ type: 'presence:query_result', map: result }));
        break;
      }

      case 'typing': {
        if (!data.toUserId || typeof data.toUserId !== 'string') return;
        this.sendToUser(data.toUserId, {
          type: 'typing',
          fromUserId: meta.userId,
          active: Boolean(data.active),
        });
        break;
      }

      // ---- 1:1 WebRTC Call Signaling ----
      case 'call:invite': {
        if (!data.toUserId || !data.callId || (data.callType !== 'audio' && data.callType !== 'video')) return;
        const now = new Date().toISOString();
        // Record call metadata in D1 (NO audio/video media)
        try {
          await this.env.DB.prepare(
            `INSERT OR IGNORE INTO calls (id, caller_id, callee_id, call_type, status, started_at)
             VALUES (?1, ?2, ?3, ?4, 'ringing', ?5)`
          )
            .bind(data.callId, meta.userId, data.toUserId, data.callType, now)
            .run();
        } catch {
          // Continue signaling even if metadata write briefly fails
        }

        const delivered = this.sendToUser(data.toUserId, {
          type: 'call:incoming',
          callId: data.callId,
          fromUserId: meta.userId,
          fromUser: {
            id: meta.userId,
            username: meta.username,
            displayName: meta.displayName,
            avatarColor: meta.avatarColor,
          },
          callType: data.callType,
          startedAt: now,
        });

        if (delivered === 0) {
          // Callee offline — mark as missed immediately
          try {
            await this.env.DB.prepare(
              `UPDATE calls SET status = 'missed', ended_at = ?1 WHERE id = ?2 AND status = 'ringing'`
            )
              .bind(now, data.callId)
              .run();
          } catch {
            // Ignore
          }
          ws.send(
            JSON.stringify({
              type: 'call:unavailable',
              callId: data.callId,
              reason: 'offline',
            })
          );
        }
        break;
      }

      case 'call:accept': {
        if (!data.toUserId || !data.callId) return;
        const now = new Date().toISOString();
        try {
          await this.env.DB.prepare(
            `UPDATE calls SET status = 'answered', answered_at = ?1 WHERE id = ?2`
          )
            .bind(now, data.callId)
            .run();
        } catch {
          // Ignore
        }
        this.sendToUser(data.toUserId, {
          type: 'call:accepted',
          callId: data.callId,
          fromUserId: meta.userId,
        });
        break;
      }

      case 'call:offer': {
        if (!data.toUserId || !data.callId || !data.sdp) return;
        this.sendToUser(data.toUserId, {
          type: 'call:offer',
          callId: data.callId,
          fromUserId: meta.userId,
          callType: data.callType === 'video' ? 'video' : 'audio',
          sdp: data.sdp,
        });
        break;
      }

      case 'call:answer': {
        if (!data.toUserId || !data.callId || !data.sdp) return;
        this.sendToUser(data.toUserId, {
          type: 'call:answer',
          callId: data.callId,
          fromUserId: meta.userId,
          sdp: data.sdp,
        });
        break;
      }

      case 'call:ice': {
        if (!data.toUserId || !data.callId || !data.candidate) return;
        this.sendToUser(data.toUserId, {
          type: 'call:ice',
          callId: data.callId,
          fromUserId: meta.userId,
          candidate: data.candidate,
        });
        break;
      }

      case 'call:reject': {
        if (!data.toUserId || !data.callId) return;
        const now = new Date().toISOString();
        const status = data.reason === 'missed' ? 'missed' : 'rejected';
        try {
          await this.env.DB.prepare(
            `UPDATE calls SET status = ?1, ended_at = ?2 WHERE id = ?3 AND status = 'ringing'`
          )
            .bind(status, now, data.callId)
            .run();
        } catch {
          // Ignore
        }
        this.sendToUser(data.toUserId, {
          type: 'call:rejected',
          callId: data.callId,
          fromUserId: meta.userId,
          reason: data.reason || 'rejected',
        });
        break;
      }

      case 'call:busy': {
        if (!data.toUserId || !data.callId) return;
        const now = new Date().toISOString();
        try {
          await this.env.DB.prepare(
            `UPDATE calls SET status = 'missed', ended_at = ?1 WHERE id = ?2 AND status = 'ringing'`
          )
            .bind(now, data.callId)
            .run();
        } catch {
          // Ignore
        }
        this.sendToUser(data.toUserId, {
          type: 'call:busy',
          callId: data.callId,
          fromUserId: meta.userId,
        });
        break;
      }

      case 'call:end': {
        if (!data.toUserId || !data.callId) return;
        const now = new Date().toISOString();
        const durationSec = Math.max(0, Math.min(86400, Math.floor(Number(data.durationSec) || 0)));
        try {
          const existing = await this.env.DB.prepare(`SELECT status, answered_at FROM calls WHERE id = ?1`)
            .bind(data.callId)
            .first<{ status: string; answered_at: string | null }>();
          if (existing) {
            const finalStatus = existing.answered_at ? 'ended' : 'missed';
            await this.env.DB.prepare(
              `UPDATE calls SET status = ?1, ended_at = ?2, duration_sec = ?3 WHERE id = ?4`
            )
              .bind(finalStatus, now, existing.answered_at ? durationSec : 0, data.callId)
              .run();
          }
        } catch {
          // Ignore
        }
        this.sendToUser(data.toUserId, {
          type: 'call:ended',
          callId: data.callId,
          fromUserId: meta.userId,
          durationSec,
        });
        break;
      }

      default:
        break;
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const meta = ws.deserializeAttachment() as SocketAttachment | null;
    if (!meta?.userId) return;
    // Check if any remaining sockets exist for this user
    const remaining = this.getSocketsByUser(meta.userId).filter((s) => s !== ws);
    if (remaining.length === 0) {
      const now = new Date().toISOString();
      try {
        await this.env.DB.prepare(`UPDATE users SET last_seen_at = ?1 WHERE id = ?2`)
          .bind(now, meta.userId)
          .run();
      } catch {
        // Ignore
      }
      this.broadcastAll(
        {
          type: 'presence:update',
          userId: meta.userId,
          online: false,
          lastSeenAt: now,
        },
        meta.userId
      );
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }
}

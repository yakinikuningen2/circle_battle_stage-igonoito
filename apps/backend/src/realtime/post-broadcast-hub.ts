import {
  POST_EVENTS_WS_PING_MESSAGE,
  POST_EVENTS_WS_PONG_MESSAGE,
  postDiffEventSchema,
  postStreamConnectedEventSchema,
  type PostDiffEvent,
} from "@logeek/shared";
import {
  DurableObject,
  type DurableObjectState,
  type HibernatableWebSocket,
} from "cloudflare:workers";
import type { BackendBindings, BroadcastDeliveryResult } from "../types/bindings";

export const MAX_WEBSOCKET_CONNECTIONS = 100;
export const MAX_UNSOLICITED_MESSAGE_BYTES = 1024;
export const MAX_UNSOLICITED_MESSAGES = 3;
const RESERVED_WEBSOCKET_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

interface SocketAttachment {
  connectionId: string;
  connectedAt: string;
  unsolicitedMessages: number;
}

const parseAttachment = (raw: unknown): SocketAttachment | null => {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.connectionId !== "string" ||
    typeof record.connectedAt !== "string" ||
    typeof record.unsolicitedMessages !== "number"
  ) {
    return null;
  }
  return {
    connectionId: record.connectionId,
    connectedAt: record.connectedAt,
    unsolicitedMessages: record.unsolicitedMessages,
  };
};

const getMessageByteLength = (message: string | ArrayBuffer): number => {
  if (typeof message === "string") {
    return new TextEncoder().encode(message).byteLength;
  }
  return message.byteLength;
};

/**
 * Durable Objects WebSocket Hibernation 配信ハブ（完全読み取り専用・Workers 専用モジュール）。
 *
 * - 配信対象ソケットはインメモリ保持せず、常に `this.ctx.getWebSockets()` から取得する。
 * - `"ping"` -> `"pong"` はエッジの AutoResponse で処理し、Hibernation からの不要な復帰を防ぐ。
 * - 同時接続数とクライアントからの不要メッセージ数を制限し、Workers 無料枠を保護する。
 */
export class PostBroadcastHub extends DurableObject<BackendBindings> {
  constructor(ctx: DurableObjectState, env: BackendBindings) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(POST_EVENTS_WS_PING_MESSAGE, POST_EVENTS_WS_PONG_MESSAGE),
    );
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(
        JSON.stringify({
          error: {
            code: "CLIENT_ERROR",
            message: "WebSocket アップグレードヘッダが必要です",
          },
        }),
        {
          status: 426,
          headers: { "Content-Type": "application/json; charset=UTF-8" },
        },
      );
    }

    if (this.ctx.getWebSockets().length >= MAX_WEBSOCKET_CONNECTIONS) {
      return new Response(
        JSON.stringify({
          error: {
            code: "CLIENT_ERROR",
            message: "同時接続数の上限に達しました",
          },
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json; charset=UTF-8",
            "Retry-After": "5",
          },
        },
      );
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);

    const attachment: SocketAttachment = {
      connectionId: crypto.randomUUID().slice(0, 8),
      connectedAt: new Date().toISOString(),
      unsolicitedMessages: 0,
    };
    server.serializeAttachment(attachment);

    try {
      const connectedMessage = postStreamConnectedEventSchema.parse({
        type: "connected",
        eventId: crypto.randomUUID(),
        occurredAt: new Date().toISOString(),
      });
      server.send(JSON.stringify(connectedMessage));
    } catch {
      // 接続直後の送信失敗時は切断処理へ委ねる
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async broadcastPostEvent(event: PostDiffEvent): Promise<BroadcastDeliveryResult> {
    const safeEvent = postDiffEventSchema.parse(event);
    const serialized = JSON.stringify(safeEvent);
    const sockets = this.ctx.getWebSockets();

    let delivered = 0;
    let failed = 0;

    for (const ws of sockets) {
      try {
        ws.send(serialized);
        delivered += 1;
      } catch {
        failed += 1;
        try {
          ws.close(1011, "Delivery failed");
        } catch {
          // ignore close error on broken socket
        }
      }
    }

    return {
      eventId: safeEvent.eventId,
      delivered,
      failed,
      totalSockets: sockets.length,
    };
  }

  override webSocketMessage(ws: HibernatableWebSocket, message: string | ArrayBuffer): void {
    // 読み取り専用のためクライアントからのメッセージで状態変更・再配信は行わない
    if (getMessageByteLength(message) > MAX_UNSOLICITED_MESSAGE_BYTES) {
      try {
        ws.close(1009, "Read-only WebSocket: message too large");
      } catch {
        // already closed
      }
      return;
    }

    const attachment = parseAttachment(ws.deserializeAttachment());
    const nextCount = (attachment?.unsolicitedMessages ?? 0) + 1;
    if (nextCount >= MAX_UNSOLICITED_MESSAGES) {
      try {
        ws.close(1008, "Read-only WebSocket");
      } catch {
        // already closed
      }
      return;
    }

    const nextAttachment: SocketAttachment = attachment
      ? {
          ...attachment,
          unsolicitedMessages: nextCount,
        }
      : {
          connectionId: "unknown",
          connectedAt: new Date().toISOString(),
          unsolicitedMessages: nextCount,
        };
    ws.serializeAttachment(nextAttachment);
  }

  override webSocketClose(
    ws: HibernatableWebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): void {
    try {
      // RFC 6455 の予約済みステータスコードは ws.close() に渡すと例外・1006異常終了になるため引数なしで閉じる
      if (RESERVED_WEBSOCKET_CLOSE_CODES.has(code)) {
        ws.close();
      } else {
        ws.close(code, reason);
      }
    } catch {
      // already closed
    }
  }

  override webSocketError(ws: HibernatableWebSocket, _error: unknown): void {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // already closed
    }
  }
}

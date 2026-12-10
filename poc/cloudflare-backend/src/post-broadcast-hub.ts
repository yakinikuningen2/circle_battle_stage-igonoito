import { DurableObject } from "cloudflare:workers";
import { postResponseSchema, type PostResponse } from "@logeek/shared";

export const REALTIME_WS_SUBPROTOCOL = "logeek-poc";
export const GLOBAL_BROADCAST_HUB_NAME = "global";

export interface DoInstanceMeta {
  doInstanceId: string;
  doBootedAt: string;
}

export interface PostCreatedBroadcastEvent {
  type: "post.created";
  eventId: string;
  occurredAt: string;
  post: PostResponse;
  meta: DoInstanceMeta;
}

export interface BroadcastDeliveryResult {
  eventId: string;
  delivered: number;
  failed: number;
  totalSockets: number;
  doInstanceId: string;
  doBootedAt: string;
}

export interface PostBroadcastHubBinding {
  POST_BROADCAST_HUB?: DurableObjectNamespace<PostBroadcastHub>;
}

/**
 * 配信対象ペイロードを @logeek/shared の postResponseSchema に通して正規化し、
 * authorDiscordId 等の非公開フィールドが構造上混入しないことを保証する。
 */
export const buildSafePostCreatedEvent = (
  post: PostResponse,
  meta: DoInstanceMeta,
): PostCreatedBroadcastEvent => {
  const safePost = postResponseSchema.parse(post);
  return {
    type: "post.created",
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
    post: safePost,
    meta,
  };
};

interface SocketAttachment {
  connectionId: string;
  connectedAt: string;
}

/**
 * PoC-3: Durable Objects WebSocket Hibernation 配信ハブ（読み取り専用）
 *
 * - 配信対象ソケットはインメモリ状態を持たず、必ず this.ctx.getWebSockets() から取得する。
 * - instanceId / bootedAt は Hibernation による退避・再起動を観測する診断専用であり、
 *   配信制御や接続管理には一切依存しない。
 */
export class PostBroadcastHub extends DurableObject {
  private readonly instanceId: string;
  private readonly bootedAt: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.instanceId = crypto.randomUUID().slice(0, 8);
    this.bootedAt = new Date().toISOString();

    // "ping" -> "pong" は DO を Hibernation から起こさずエッジ層で自動応答する
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // WebSocket Hibernation API で受理（ws.accept() ではなく ctx.acceptWebSocket()）
    this.ctx.acceptWebSocket(server);

    const attachment: SocketAttachment = {
      connectionId: crypto.randomUUID().slice(0, 8),
      connectedAt: new Date().toISOString(),
    };
    server.serializeAttachment(attachment);

    // 接続直後の単一ソケットへのみ初期メタ情報を返す
    try {
      server.send(
        JSON.stringify({
          type: "connected",
          connectionId: attachment.connectionId,
          connectedAt: attachment.connectedAt,
          connectedClients: this.ctx.getWebSockets().length,
          meta: {
            doInstanceId: this.instanceId,
            doBootedAt: this.bootedAt,
          },
        }),
      );
    } catch {
      // 接続直後の送信失敗時は切断イベントへ委ねる
    }

    const responseHeaders = new Headers();
    if (request.headers.has("sec-websocket-protocol")) {
      responseHeaders.set("Sec-WebSocket-Protocol", REALTIME_WS_SUBPROTOCOL);
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: responseHeaders,
    });
  }

  /**
   * DB コミット成功後に Backend Worker から RPC 呼び出しされるブロードキャスト処理。
   * 配信対象は常に this.ctx.getWebSockets() から取得する。
   */
  async broadcastPostCreated(post: PostResponse): Promise<BroadcastDeliveryResult> {
    const event = buildSafePostCreatedEvent(post, {
      doInstanceId: this.instanceId,
      doBootedAt: this.bootedAt,
    });
    const serialized = JSON.stringify(event);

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
      eventId: event.eventId,
      delivered,
      failed,
      totalSockets: sockets.length,
      doInstanceId: this.instanceId,
      doBootedAt: this.bootedAt,
    };
  }

  /**
   * 読み取り専用 WebSocket のため、クライアントからの任意メッセージは一切配信・状態変更せず無視する。
   * （"ping" は constructor の setWebSocketAutoResponse がエッジで "pong" 応答する）
   */
  override webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void {
    // intentionally read-only: ignore unsolicited client frames
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  override webSocketError(ws: WebSocket, _error: unknown): void {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // already closed
    }
  }
}

export interface NotifyPostCreatedParams {
  hubNamespace: DurableObjectNamespace<PostBroadcastHub> | undefined;
  post: PostResponse;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * DB コミット完了後に呼び出すベストエフォート配信ヘルパ。
 * 配信処理で例外が発生しても呼び出し元（HTTP 201 応答・DB 登録成功）へは決して波及させない。
 */
export const notifyPostCreatedBestEffort = (params: NotifyPostCreatedParams): void => {
  const { hubNamespace, post, waitUntil } = params;
  if (!hubNamespace) {
    return;
  }

  const task = (async () => {
    try {
      const safePost = postResponseSchema.parse(post);
      const stub = hubNamespace.get(hubNamespace.idFromName(GLOBAL_BROADCAST_HUB_NAME));
      const result = await stub.broadcastPostCreated(safePost);
      console.log("Post broadcast completed", {
        eventId: result.eventId,
        delivered: result.delivered,
        failed: result.failed,
        totalSockets: result.totalSockets,
        doInstanceId: result.doInstanceId,
      });
    } catch (error: unknown) {
      // 配信失敗を DB 登録失敗として扱わず、機密を含まない安全なログのみ残す
      console.error("Post broadcast failed (DB commit already succeeded)", {
        name: error instanceof Error ? error.name : "UnknownError",
      });
    }
  })();

  if (waitUntil) {
    try {
      waitUntil(task);
      return;
    } catch {
      // executionCtx 未提供のテスト環境等ではバックグラウンド実行を継続
    }
  }
  void task;
};

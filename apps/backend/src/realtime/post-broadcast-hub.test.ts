import {
  POST_EVENTS_WS_PING_MESSAGE,
  POST_EVENTS_WS_PONG_MESSAGE,
  postStreamConnectedEventSchema,
  postStreamServerMessageSchema,
  type PostResponse,
} from "@logeek/shared";
import type { DurableObjectState, HibernatableWebSocket } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendBindings } from "../types/bindings";
import {
  MAX_UNSOLICITED_MESSAGE_BYTES,
  MAX_UNSOLICITED_MESSAGES,
  MAX_WEBSOCKET_CONNECTIONS,
  PostBroadcastHub,
} from "./post-broadcast-hub";
import { buildPostDiffEvent } from "./post-events";

const SAMPLE_POST_ID = "550e8400-e29b-41d4-a716-446655440001";
const SAMPLE_TIMESTAMP = "2026-12-11T05:00:00.000Z";

const createSamplePost = (): PostResponse => ({
  id: SAMPLE_POST_ID,
  title: "リアルタイム共有作品",
  url: "https://example.com/live",
  comment: "公開中です",
  status: "published",
  tags: ["Cloudflare", "Hono"],
  ogpImageUrl: null,
  createdAt: SAMPLE_TIMESTAMP,
  updatedAt: SAMPLE_TIMESTAMP,
});

interface MockSocket extends HibernatableWebSocket {
  sentMessages: string[];
  closeCalls: Array<{ code?: number; reason?: string }>;
}

const createMockSocket = (overrides: Partial<MockSocket> = {}): MockSocket => {
  let attachment: unknown = null;
  const sentMessages: string[] = [];
  const closeCalls: Array<{ code?: number; reason?: string }> = [];

  return {
    sentMessages,
    closeCalls,
    send: vi.fn((message: string | ArrayBuffer | ArrayBufferView) => {
      sentMessages.push(typeof message === "string" ? message : "[binary]");
    }),
    close: vi.fn((code?: number, reason?: string) => {
      closeCalls.push({ code, reason });
    }),
    serializeAttachment: vi.fn((next: unknown) => {
      attachment = next;
    }),
    deserializeAttachment: vi.fn(() => attachment),
    ...overrides,
  };
};

describe("PostBroadcastHub", () => {
  const originalWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const originalAutoPair = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
  const originalResponse = globalThis.Response;

  beforeEach(() => {
    class MockWebSocketRequestResponsePair {
      readonly request: string;
      readonly response: string;
      constructor(request: string, response: string) {
        this.request = request;
        this.response = response;
      }
    }

    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair =
      MockWebSocketRequestResponsePair;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    (globalThis as Record<string, unknown>).WebSocketPair = originalWebSocketPair;
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = originalAutoPair;
    globalThis.Response = originalResponse;
  });

  const createHubWithSockets = (initialSockets: HibernatableWebSocket[] = []) => {
    const sockets = [...initialSockets];
    const autoResponseCalls: unknown[] = [];
    const ctx: DurableObjectState = {
      acceptWebSocket: vi.fn((ws: HibernatableWebSocket) => {
        sockets.push(ws);
      }),
      getWebSockets: vi.fn(() => sockets),
      setWebSocketAutoResponse: vi.fn((pair) => {
        autoResponseCalls.push(pair);
      }),
    };
    const hub = new PostBroadcastHub(ctx, {} as BackendBindings);
    return { hub, ctx, sockets, autoResponseCalls };
  };

  it("ping -> pong の自動応答を設定する", () => {
    const { autoResponseCalls } = createHubWithSockets();

    expect(autoResponseCalls).toHaveLength(1);
    expect(autoResponseCalls[0]).toEqual({
      request: POST_EVENTS_WS_PING_MESSAGE,
      response: POST_EVENTS_WS_PONG_MESSAGE,
    });
  });

  it("Upgrade ヘッダがない fetch は 426 を返す", async () => {
    const { hub } = createHubWithSockets();

    const res = await hub.fetch(new Request("https://example.com/api/events"));

    expect(res.status).toBe(426);
  });

  it("同時接続数が上限に達している場合は 429 を返し acceptWebSocket しない", async () => {
    const existing = Array.from({ length: MAX_WEBSOCKET_CONNECTIONS }, () => createMockSocket());
    const { hub, ctx } = createHubWithSockets(existing);

    const res = await hub.fetch(
      new Request("https://example.com/api/events", {
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(ctx.acceptWebSocket).not.toHaveBeenCalled();
  });

  it("WebSocket upgrade を受理して connected メッセージを送信し 101 応答を返す", async () => {
    const clientSocket = createMockSocket();
    const serverSocket = createMockSocket();

    class MockWebSocketPair {
      0 = clientSocket;
      1 = serverSocket;
    }
    (globalThis as Record<string, unknown>).WebSocketPair = MockWebSocketPair;

    const capturedInits: Array<ResponseInit | undefined> = [];
    globalThis.Response = class MockResponse {
      readonly status: number;
      readonly webSocket?: unknown;
      constructor(_body?: BodyInit | null, init?: ResponseInit) {
        capturedInits.push(init);
        this.status = init?.status ?? 200;
        this.webSocket = (init as { webSocket?: unknown } | undefined)?.webSocket;
      }
    } as unknown as typeof Response;

    const { hub, ctx } = createHubWithSockets();
    const res = await hub.fetch(
      new Request("https://example.com/api/events", {
        headers: { Upgrade: "websocket" },
      }),
    );

    expect(res.status).toBe(101);
    expect(capturedInits[0]).toMatchObject({ status: 101, webSocket: clientSocket });
    expect(ctx.acceptWebSocket).toHaveBeenCalledWith(serverSocket);
    expect(serverSocket.sentMessages).toHaveLength(1);
    const connected = postStreamConnectedEventSchema.parse(
      JSON.parse(serverSocket.sentMessages[0]!),
    );
    expect(connected.type).toBe("connected");
  });

  it("複数クライアントへ差分イベントを配信し、非公開情報を除去・壊れたソケットを切断する", async () => {
    const healthyA = createMockSocket();
    const healthyB = createMockSocket();
    const broken = createMockSocket({
      send: vi.fn(() => {
        throw new Error("Socket closed");
      }),
    });
    const { hub } = createHubWithSockets([healthyA, broken, healthyB]);

    const rawPostWithSecret = {
      ...createSamplePost(),
      authorDiscordId: "999888777666555444",
    } as PostResponse;
    const event = buildPostDiffEvent({ type: "post.created", post: rawPostWithSecret });

    const result = await hub.broadcastPostEvent(event);

    expect(result).toEqual({
      eventId: event.eventId,
      delivered: 2,
      failed: 1,
      totalSockets: 3,
    });
    expect(healthyA.sentMessages).toHaveLength(1);
    expect(healthyB.sentMessages).toHaveLength(1);
    expect(healthyA.sentMessages[0]).not.toContain("authorDiscordId");
    const parsed = postStreamServerMessageSchema.parse(JSON.parse(healthyA.sentMessages[0]!));
    expect(parsed.type).toBe("post.created");
    expect(broken.closeCalls).toEqual([{ code: 1011, reason: "Delivery failed" }]);

    const deleteEvent = buildPostDiffEvent({ type: "post.deleted", postId: SAMPLE_POST_ID });
    await hub.broadcastPostEvent(deleteEvent);
    expect(healthyA.sentMessages).toHaveLength(2);
    expect(JSON.parse(healthyA.sentMessages[1]!)).toMatchObject({
      type: "post.deleted",
      postId: SAMPLE_POST_ID,
    });
  });

  it("読み取り専用のため不要メッセージを無視し、上限超過時は切断する", () => {
    const { hub } = createHubWithSockets();
    const socket = createMockSocket();
    socket.serializeAttachment({
      connectionId: "conn-1",
      connectedAt: SAMPLE_TIMESTAMP,
      unsolicitedMessages: 0,
    });

    hub.webSocketMessage(socket, "x".repeat(MAX_UNSOLICITED_MESSAGE_BYTES + 1));
    expect(socket.closeCalls).toEqual([
      { code: 1009, reason: "Read-only WebSocket: message too large" },
    ]);

    const spamSocket = createMockSocket();
    spamSocket.serializeAttachment({
      connectionId: "conn-2",
      connectedAt: SAMPLE_TIMESTAMP,
      unsolicitedMessages: 0,
    });
    for (let i = 0; i < MAX_UNSOLICITED_MESSAGES; i += 1) {
      hub.webSocketMessage(spamSocket, "hello");
    }
    expect(spamSocket.closeCalls).toEqual([{ code: 1008, reason: "Read-only WebSocket" }]);
    expect(spamSocket.sentMessages).toEqual([]);
  });

  it("予約済みクローズコード (1004, 1005, 1006, 1015) では引数なしで ws.close() を呼び、通常コードは引き継ぐ", () => {
    const { hub } = createHubWithSockets();

    for (const reservedCode of [1004, 1005, 1006, 1015]) {
      const socket = createMockSocket();
      hub.webSocketClose(socket, reservedCode, "reserved", false);
      expect(socket.close).toHaveBeenCalledWith();
      expect(socket.closeCalls).toEqual([{ code: undefined, reason: undefined }]);
    }

    const normalSocket = createMockSocket();
    hub.webSocketClose(normalSocket, 1000, "Normal closure", true);
    expect(normalSocket.close).toHaveBeenCalledWith(1000, "Normal closure");
    expect(normalSocket.closeCalls).toEqual([{ code: 1000, reason: "Normal closure" }]);
  });
});

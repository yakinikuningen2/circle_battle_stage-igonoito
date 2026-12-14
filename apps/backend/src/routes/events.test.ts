import {
  POST_EVENTS_WS_PATH,
  apiErrorResponseSchema,
  type PostDiffEvent,
  type PostResponse,
} from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { BackendBindings, PostBroadcastHubNamespace } from "../types/bindings";
import { PostBroadcastHub, createWorkerApp } from "../worker";

const SAMPLE_SECRET = "test-internal-secret";
const SAMPLE_POST_ID = "550e8400-e29b-41d4-a716-446655440001";
const SAMPLE_TIMESTAMP = "2026-12-11T05:00:00.000Z";

const createSamplePost = (): PostResponse => ({
  id: SAMPLE_POST_ID,
  title: "リアルタイム配信テスト",
  url: "https://example.com/realtime",
  comment: "テストコメント",
  status: "wip",
  tags: ["Hono"],
  ogpImageUrl: null,
  createdAt: SAMPLE_TIMESTAMP,
  updatedAt: SAMPLE_TIMESTAMP,
});

describe("GET /api/events", () => {
  const originalCorsOrigin = process.env.CORS_ORIGIN;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCorsOrigin === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = originalCorsOrigin;
    }
  });

  it("Origin 未指定または未許可オリジンの接続を 403 FORBIDDEN で拒否する", async () => {
    process.env.CORS_ORIGIN = "https://logeek.example.com";
    const testApp = createApp({
      events: {
        upgradeWebSocket: vi.fn(),
      },
    });

    const missingOriginRes = await testApp.request(POST_EVENTS_WS_PATH, {
      headers: { Upgrade: "websocket" },
    });
    expect(missingOriginRes.status).toBe(403);
    expect(apiErrorResponseSchema.parse(await missingOriginRes.json()).error.code).toBe(
      "FORBIDDEN",
    );

    const evilOriginRes = await testApp.request(POST_EVENTS_WS_PATH, {
      headers: {
        Origin: "https://evil.example.com",
        Upgrade: "websocket",
      },
    });
    expect(evilOriginRes.status).toBe(403);
    expect(apiErrorResponseSchema.parse(await evilOriginRes.json()).error.code).toBe("FORBIDDEN");
  });

  it("許可オリジンでも Upgrade: websocket がなければ 426 CLIENT_ERROR を返す", async () => {
    process.env.CORS_ORIGIN = "https://logeek.example.com:443";
    const testApp = createApp({
      events: {
        upgradeWebSocket: vi.fn(),
      },
    });

    const res = await testApp.request(POST_EVENTS_WS_PATH, {
      headers: {
        Origin: "https://logeek.example.com",
      },
    });

    expect(res.status).toBe(426);
    expect(apiErrorResponseSchema.parse(await res.json()).error.code).toBe("CLIENT_ERROR");
  });

  it("許可オリジンかつ WebSocket upgrade 時に認証ヘッダを除去して DO へ委譲する", async () => {
    process.env.CORS_ORIGIN = "https://logeek.example.com";
    const forwardedHeadersList: Headers[] = [];
    const hubNamespace: PostBroadcastHubNamespace = {
      idFromName: vi.fn(() => ({ toString: () => "global" })),
      get: vi.fn(() => ({
        fetch: vi.fn(async (request: Request) => {
          forwardedHeadersList.push(request.headers);
          return new Response("ok", { status: 200 });
        }),
        broadcastPostEvent: vi.fn(),
      })),
    };
    const testApp = createApp();
    const env: BackendBindings = {
      CORS_ORIGIN: "https://logeek.example.com",
      POST_BROADCAST_HUB: hubNamespace,
    };

    const res = await testApp.request(
      POST_EVENTS_WS_PATH,
      {
        headers: {
          Origin: "https://logeek.example.com",
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
          Authorization: "Bearer super-secret",
          "X-Internal-Secret": "internal-secret",
          Cookie: "session=secret",
        },
      },
      env,
    );

    expect(res.status).toBe(200);
    expect(forwardedHeadersList).toHaveLength(1);
    const forwarded = forwardedHeadersList[0]!;
    expect(forwarded.get("origin")).toBe("https://logeek.example.com");
    expect(forwarded.get("upgrade")).toBe("websocket");
    expect(forwarded.get("authorization")).toBeNull();
    expect(forwarded.get("x-internal-secret")).toBeNull();
    expect(forwarded.get("cookie")).toBeNull();
  });

  it("101 相当の WebSocket アップグレード応答を CORS ミドルウェアで再構築せずそのまま返す", async () => {
    process.env.CORS_ORIGIN = "https://logeek.example.com";
    const mockUpgradeResponse = {
      status: 101,
      headers: new Headers(),
      bodyUsed: false,
    } as Response;
    const testApp = createApp({
      events: {
        upgradeWebSocket: vi.fn().mockResolvedValue(mockUpgradeResponse),
      },
    });

    const res = await testApp.request(POST_EVENTS_WS_PATH, {
      headers: {
        Origin: "https://logeek.example.com",
        Upgrade: "websocket",
      },
    });

    expect(res).toBe(mockUpgradeResponse);
  });

  it("POST_BROADCAST_HUB 未設定時は 500 INTERNAL_SERVER_ERROR を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.CORS_ORIGIN = "http://localhost:3000";
    const testApp = createApp();

    const res = await testApp.request(
      POST_EVENTS_WS_PATH,
      {
        headers: {
          Origin: "http://localhost:3000",
          Upgrade: "websocket",
        },
      },
      {},
    );

    expect(res.status).toBe(500);
    expect(apiErrorResponseSchema.parse(await res.json()).error.code).toBe("INTERNAL_SERVER_ERROR");
  });

  it("Workers エントリは PostBroadcastHub を公開し、process.env.CORS_ORIGIN へフォールバックしない", async () => {
    expect(PostBroadcastHub).toBeTypeOf("function");
    process.env.CORS_ORIGIN = "https://process-env-only.example.com";
    const workerApp = createWorkerApp();

    const res = await workerApp.request(
      POST_EVENTS_WS_PATH,
      {
        headers: {
          Origin: "https://process-env-only.example.com",
          Upgrade: "websocket",
        },
      },
      {},
    );

    expect(res.status).toBe(403);
    expect(apiErrorResponseSchema.parse(await res.json()).error.code).toBe("FORBIDDEN");
  });
});

describe("書き込み成功後の差分イベント配信連携", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("POST(新規)・PATCH・DELETE の成功後に差分イベントを通知し、リプレイや失敗時は通知しない", async () => {
    const emittedEvents: PostDiffEvent[] = [];
    const samplePost = createSamplePost();

    const createPostWithIdempotency = vi
      .fn()
      .mockResolvedValueOnce({ post: samplePost, replayed: false })
      .mockResolvedValueOnce({ post: samplePost, replayed: true });
    const updatePost = vi
      .fn()
      .mockResolvedValueOnce({ ...samplePost, status: "published" as const })
      .mockRejectedValueOnce(new Error("DB rollback"));
    const deletePost = vi.fn().mockResolvedValueOnce(undefined);

    const testApp = createApp({
      postsWrite: {
        internalApiSecret: SAMPLE_SECRET,
        createPostWithIdempotency,
        updatePost,
        deletePost,
        notifyPostEvent: (event) => {
          emittedEvents.push(event);
        },
      },
    });

    const authHeaders = {
      "Content-Type": "application/json",
      "X-Internal-Secret": SAMPLE_SECRET,
    };

    const createRes = await testApp.request("/api/posts", {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "interaction-1" },
      body: JSON.stringify({
        title: "リアルタイム配信テスト",
        url: "https://example.com/realtime",
        authorDiscordId: "123456789012345678",
      }),
    });
    expect(createRes.status).toBe(201);
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]?.type).toBe("post.created");

    // Idempotency-Key リプレイ時は重複配信しない
    const replayRes = await testApp.request("/api/posts", {
      method: "POST",
      headers: { ...authHeaders, "Idempotency-Key": "interaction-1" },
      body: JSON.stringify({
        title: "リアルタイム配信テスト",
        url: "https://example.com/realtime",
        authorDiscordId: "123456789012345678",
      }),
    });
    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get("Idempotency-Replayed")).toBe("true");
    expect(emittedEvents).toHaveLength(1);

    const patchRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        status: "published",
        authorDiscordId: "123456789012345678",
      }),
    });
    expect(patchRes.status).toBe(200);
    expect(emittedEvents).toHaveLength(2);
    expect(emittedEvents[1]?.type).toBe("post.updated");

    // ロールバック相当の失敗時は配信しない
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failedPatchRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        status: "published",
        authorDiscordId: "123456789012345678",
      }),
    });
    expect(failedPatchRes.status).toBe(500);
    expect(emittedEvents).toHaveLength(2);

    const deleteRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "DELETE",
      headers: authHeaders,
      body: JSON.stringify({
        authorDiscordId: "123456789012345678",
      }),
    });
    expect(deleteRes.status).toBe(204);
    expect(emittedEvents).toHaveLength(3);
    expect(emittedEvents[2]).toMatchObject({
      type: "post.deleted",
      postId: SAMPLE_POST_ID,
    });
  });

  it("DELETE /api/posts/:id で大文字 UUID が指定されても小文字に正規化して削除処理と post.deleted 配信を行う", async () => {
    const emittedEvents: PostDiffEvent[] = [];
    const deletePost = vi.fn().mockResolvedValueOnce(undefined);

    const testApp = createApp({
      postsWrite: {
        internalApiSecret: SAMPLE_SECRET,
        deletePost,
        notifyPostEvent: (event) => {
          emittedEvents.push(event);
        },
      },
    });

    const uppercaseId = SAMPLE_POST_ID.toUpperCase();
    const res = await testApp.request(`/api/posts/${uppercaseId}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": SAMPLE_SECRET,
      },
      body: JSON.stringify({
        authorDiscordId: "123456789012345678",
      }),
    });

    expect(res.status).toBe(204);
    expect(deletePost).toHaveBeenCalledWith(SAMPLE_POST_ID, {
      authorDiscordId: "123456789012345678",
    });
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]).toMatchObject({
      type: "post.deleted",
      postId: SAMPLE_POST_ID,
    });
  });

  it("配信処理が失敗しても書き込み API の成功応答には影響しない", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const samplePost = createSamplePost();

    const testApp = createApp({
      postsWrite: {
        internalApiSecret: SAMPLE_SECRET,
        createPostWithIdempotency: vi.fn().mockResolvedValue({ post: samplePost, replayed: false }),
        notifyPostEvent: vi.fn().mockRejectedValue(new Error("DO broadcast failed")),
      },
    });

    const res = await testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": SAMPLE_SECRET,
      },
      body: JSON.stringify({
        title: "リアルタイム配信テスト",
        url: "https://example.com/realtime",
        authorDiscordId: "123456789012345678",
      }),
    });

    expect(res.status).toBe(201);
  });
});

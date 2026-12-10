import {
  apiErrorResponseSchema,
  postResponseSchema,
  postsListResponseSchema,
} from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "./db/client";
import type { Database } from "./db/client";
import { withHyperdriveDb, type HyperdrivePgClient } from "./db/hyperdrive";
import { AppError } from "./errors/app-error";
import type { BackendBindings } from "./types/bindings";
import workerApp, { createWorkerApp } from "./worker";

const WORKER_SECRET = "worker-binding-internal-secret-value";
const NODE_SECRET = "node-process-env-secret-must-not-be-used";
const FAKE_HYPERDRIVE_URL = "postgresql://user:super-secret-pass@hyperdrive.internal:5432/neondb";
const SAMPLE_POST_ID = "11111111-1111-4111-8111-111111111111";

const createMockPgClient = (overrides: Partial<HyperdrivePgClient> = {}) => {
  const events: string[] = [];
  const client: HyperdrivePgClient = {
    on: vi.fn((event) => {
      events.push(`on:${event}`);
      return client;
    }),
    connect: vi.fn(async () => {
      events.push("connect");
    }),
    end: vi.fn(async () => {
      events.push("end");
    }),
    ...overrides,
  };
  return { client, events };
};

describe("Cloudflare Workers エントリ（src/worker.ts）", () => {
  const originalInternalSecret = process.env.INTERNAL_API_SECRET;
  const originalCorsOrigin = process.env.CORS_ORIGIN;
  const originalDatabaseUrl = process.env.DATABASE_URL;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalInternalSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET;
    } else {
      process.env.INTERNAL_API_SECRET = originalInternalSecret;
    }
    if (originalCorsOrigin === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = originalCorsOrigin;
    }
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("GET /health と未定義ルート 404 が HYPERDRIVE 未設定でも統一形式で動作する", async () => {
    const healthRes = await workerApp.fetch(new Request("https://backend.internal/health"), {});
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const notFoundRes = await workerApp.fetch(
      new Request("https://backend.internal/unknown-route"),
      {},
    );
    expect(notFoundRes.status).toBe(404);
    const notFoundBody = apiErrorResponseSchema.parse(await notFoundRes.json());
    expect(notFoundBody.error.code).toBe("NOT_FOUND");
  });

  it("Workers では c.env.INTERNAL_API_SECRET 未設定時に process.env へフォールバックせず書き込みを拒否する", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.INTERNAL_API_SECRET = NODE_SECRET;
    const resolveDbRunnerSpy = vi.fn();
    const testWorker = createWorkerApp({
      deps: { resolveDbRunner: resolveDbRunnerSpy },
    });

    const postRes = await testWorker.fetch(
      new Request("https://backend.internal/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": NODE_SECRET,
        },
        body: JSON.stringify({
          title: "テスト作品",
          url: "https://example.com/work",
          authorDiscordId: "123456789012345678",
        }),
      }),
      {},
    );

    expect(postRes.status).toBe(500);
    const postRaw = await postRes.text();
    expect(postRaw).not.toContain(NODE_SECRET);
    expect(apiErrorResponseSchema.parse(JSON.parse(postRaw)).error.code).toBe(
      "INTERNAL_SERVER_ERROR",
    );
    expect(resolveDbRunnerSpy).not.toHaveBeenCalled();

    const patchRes = await testWorker.fetch(
      new Request(`https://backend.internal/api/posts/${SAMPLE_POST_ID}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": NODE_SECRET,
        },
        body: JSON.stringify({ title: "更新", authorDiscordId: "123456789012345678" }),
      }),
      {},
    );
    expect(patchRes.status).toBe(500);

    const deleteRes = await testWorker.fetch(
      new Request(`https://backend.internal/api/posts/${SAMPLE_POST_ID}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": NODE_SECRET,
        },
        body: JSON.stringify({ authorDiscordId: "123456789012345678" }),
      }),
      {},
    );
    expect(deleteRes.status).toBe(500);
    expect(resolveDbRunnerSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(NODE_SECRET);
  });

  it("Workers の c.env.INTERNAL_API_SECRET で未認証 401・不正 403・正当シークレット通過を制御し、公開 GET には干渉しない", async () => {
    const createdPost = {
      id: SAMPLE_POST_ID,
      title: "Workers 移行作品",
      url: "https://example.com/workers",
      comment: "Service Binding 経由",
      status: "wip" as const,
      tags: ["Hono"],
      ogpImageUrl: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
    const createPostMock = vi.fn().mockResolvedValue(createdPost);
    const updatePostMock = vi.fn().mockResolvedValue({ ...createdPost, title: "更新済み" });
    const deletePostMock = vi.fn().mockResolvedValue(undefined);
    const testWorker = createWorkerApp({
      deps: {
        postReadService: { listPosts: vi.fn().mockResolvedValue({ posts: [createdPost] }) },
        postsWrite: {
          createPost: createPostMock,
          updatePost: updatePostMock,
          deletePost: deletePostMock,
        },
      },
    });
    const env: BackendBindings = { INTERNAL_API_SECRET: WORKER_SECRET };

    // 公開 GET は内部認証なしで通過
    const getRes = await testWorker.fetch(new Request("https://backend.internal/api/posts"), env);
    expect(getRes.status).toBe(200);
    expect(postsListResponseSchema.parse(await getRes.json()).posts).toHaveLength(1);

    // 未認証 POST は 401
    const unauthRes = await testWorker.fetch(
      new Request("https://backend.internal/api/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "不正投稿",
          url: "https://example.com/unauth",
          authorDiscordId: "123456789012345678",
        }),
      }),
      env,
    );
    expect(unauthRes.status).toBe(401);

    // 不正シークレットは 403
    const wrongRes = await testWorker.fetch(
      new Request("https://backend.internal/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": "wrong-secret",
        },
        body: JSON.stringify({
          title: "不正投稿",
          url: "https://example.com/wrong",
          authorDiscordId: "123456789012345678",
        }),
      }),
      env,
    );
    expect(wrongRes.status).toBe(403);
    expect(createPostMock).not.toHaveBeenCalled();

    // 正当シークレットは POST 201 / PATCH 200 / DELETE 204
    const okPostRes = await testWorker.fetch(
      new Request("https://backend.internal/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": WORKER_SECRET,
        },
        body: JSON.stringify({
          title: "Workers 移行作品",
          url: "https://example.com/workers",
          comment: "Service Binding 経由",
          status: "wip",
          tags: ["Hono"],
          authorDiscordId: "123456789012345678",
        }),
      }),
      env,
    );
    expect(okPostRes.status).toBe(201);
    const postJson = await okPostRes.json();
    expect(postResponseSchema.parse(postJson).title).toBe("Workers 移行作品");
    expect("authorDiscordId" in postJson).toBe(false);

    const okPatchRes = await testWorker.fetch(
      new Request(`https://backend.internal/api/posts/${SAMPLE_POST_ID}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": WORKER_SECRET,
        },
        body: JSON.stringify({ title: "更新済み", authorDiscordId: "123456789012345678" }),
      }),
      env,
    );
    expect(okPatchRes.status).toBe(200);

    const okDeleteRes = await testWorker.fetch(
      new Request(`https://backend.internal/api/posts/${SAMPLE_POST_ID}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": WORKER_SECRET,
        },
        body: JSON.stringify({ authorDiscordId: "123456789012345678" }),
      }),
      env,
    );
    expect(okDeleteRes.status).toBe(204);
  });

  it("Workers の CORS は c.env.CORS_ORIGIN のみを参照し、process.env.CORS_ORIGIN へフォールバックしない", async () => {
    process.env.CORS_ORIGIN = "https://node-only.example.com";

    // c.env.CORS_ORIGIN 未設定時は process.env のオリジンを許可しない
    const fallbackBlockedRes = await workerApp.fetch(
      new Request("https://backend.internal/health", {
        headers: { Origin: "https://node-only.example.com" },
      }),
      {},
    );
    expect(fallbackBlockedRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    // c.env.CORS_ORIGIN に設定した複数オリジンは許可し、未許可オリジンは拒否する
    const env: BackendBindings = {
      CORS_ORIGIN: "https://gallery.logeek.dev, https://preview.logeek.dev",
    };
    const allowedRes = await workerApp.fetch(
      new Request("https://backend.internal/health", {
        headers: { Origin: "https://preview.logeek.dev" },
      }),
      env,
    );
    expect(allowedRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://preview.logeek.dev",
    );

    const preflightRes = await workerApp.fetch(
      new Request("https://backend.internal/api/posts", {
        method: "OPTIONS",
        headers: {
          Origin: "https://gallery.logeek.dev",
          "Access-Control-Request-Method": "GET",
        },
      }),
      env,
    );
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://gallery.logeek.dev",
    );

    const evilRes = await workerApp.fetch(
      new Request("https://backend.internal/health", {
        headers: { Origin: "https://evil.example.com" },
      }),
      env,
    );
    expect(evilRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("Workers で HYPERDRIVE 未設定時は Node.js 用 DB 接続（runWithNodeDb）へフォールバックせず 500 を返し機密を漏らさない", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const runWithNodeDbSpy = vi
      .spyOn(dbClientModule, "runWithNodeDb")
      .mockImplementation(async () => {
        throw new Error("Node.js DB path must not be used in Workers");
      });
    process.env.DATABASE_URL = FAKE_HYPERDRIVE_URL;

    const getRes = await workerApp.fetch(new Request("https://backend.internal/api/posts"), {});
    expect(getRes.status).toBe(500);
    expect(runWithNodeDbSpy).not.toHaveBeenCalled();
    const getRawText = await getRes.text();
    expect(getRawText).not.toContain("super-secret-pass");
    expect(getRawText).not.toContain("HYPERDRIVE");
    expect(apiErrorResponseSchema.parse(JSON.parse(getRawText)).error.code).toBe(
      "INTERNAL_SERVER_ERROR",
    );

    const postRes = await workerApp.fetch(
      new Request("https://backend.internal/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": "worker-secret",
        },
        body: JSON.stringify({
          title: "Fallback Guard Test",
          url: "https://example.com/fallback-guard",
          authorDiscordId: "123456789012345678",
        }),
      }),
      { INTERNAL_API_SECRET: "worker-secret" },
    );
    expect(postRes.status).toBe(500);
    expect(runWithNodeDbSpy).not.toHaveBeenCalled();
    const postRawText = await postRes.text();
    expect(postRawText).not.toContain("super-secret-pass");
    expect(postRawText).not.toContain("HYPERDRIVE");
    expect(apiErrorResponseSchema.parse(JSON.parse(postRawText)).error.code).toBe(
      "INTERNAL_SERVER_ERROR",
    );

    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("super-secret-pass");
  });

  it("Workers で Hyperdrive 経由の GET /api/posts がリクエスト単位で接続生成・解放される", async () => {
    const clients: Array<ReturnType<typeof createMockPgClient>> = [];
    const fakeDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            leftJoin: () => ({
              orderBy: async () => [],
            }),
          }),
        }),
      }),
    } as unknown as Database;

    const testWorker = createWorkerApp({
      hyperdrive: {
        clientFactory: () => {
          const mock = createMockPgClient();
          clients.push(mock);
          return mock.client;
        },
        createDrizzle: () => fakeDb,
      },
    });
    const env: BackendBindings = {
      HYPERDRIVE: { connectionString: FAKE_HYPERDRIVE_URL },
    };

    const res1 = await testWorker.fetch(new Request("https://backend.internal/api/posts"), env);
    const res2 = await testWorker.fetch(new Request("https://backend.internal/api/posts"), env);

    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ posts: [] });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ posts: [] });
    // リクエストごとに独立した pg.Client が生成され、両方とも確実に解放される
    expect(clients).toHaveLength(2);
    expect(clients[0]?.events).toEqual(["on:error", "connect", "end"]);
    expect(clients[1]?.events).toEqual(["on:error", "connect", "end"]);
  });
});

describe("Hyperdrive リクエスト単位 pg.Client 接続ライフサイクル（withHyperdriveDb）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("正常完了時に connect → 処理 → end の順で確実に解放する", async () => {
    const { client, events } = createMockPgClient();
    const fakeDb = {} as Database;

    const result = await withHyperdriveDb(
      FAKE_HYPERDRIVE_URL,
      async (db) => {
        expect(db).toBe(fakeDb);
        events.push("query");
        return "ok-result";
      },
      {
        clientFactory: () => client,
        createDrizzle: () => fakeDb,
      },
    );

    expect(result).toBe("ok-result");
    expect(events).toEqual(["on:error", "connect", "query", "end"]);
  });

  it("connect 失敗時にも end を安全に呼び出し、元の接続エラーを維持する", async () => {
    const { client, events } = createMockPgClient({
      connect: vi.fn(async () => {
        events.push("connect-fail");
        throw new Error("connection timeout");
      }),
    });

    await expect(
      withHyperdriveDb(FAKE_HYPERDRIVE_URL, async () => "unreachable", {
        clientFactory: () => client,
        createDrizzle: () => ({}) as Database,
      }),
    ).rejects.toThrow("connection timeout");

    expect(events).toEqual(["on:error", "connect-fail", "end"]);
  });

  it("処理中の例外発生時にも end を確実に呼び出し、元の AppError をそのまま伝搬する", async () => {
    const { client, events } = createMockPgClient();
    const domainError = new AppError({
      statusCode: 403,
      code: "FORBIDDEN",
      message: "この作品を編集する権限がありません",
    });

    await expect(
      withHyperdriveDb(
        FAKE_HYPERDRIVE_URL,
        async () => {
          events.push("query-throw");
          throw domainError;
        },
        {
          clientFactory: () => client,
          createDrizzle: () => ({}) as Database,
        },
      ),
    ).rejects.toBe(domainError);

    expect(events).toEqual(["on:error", "connect", "query-throw", "end"]);
  });

  it("client.end() が例外を投げても、正常時の戻り値を上書きせず機密をログに出さない", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, events } = createMockPgClient({
      end: vi.fn(async () => {
        events.push("end-fail");
        throw new Error(`close failed for ${FAKE_HYPERDRIVE_URL}`);
      }),
    });

    const result = await withHyperdriveDb(FAKE_HYPERDRIVE_URL, async () => "preserved-result", {
      clientFactory: () => client,
      createDrizzle: () => ({}) as Database,
    });

    expect(result).toBe("preserved-result");
    expect(events).toEqual(["on:error", "connect", "end-fail"]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("super-secret-pass");
  });

  it("client.end() が例外を投げても、処理中の元エラーを上書きしない", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, events } = createMockPgClient({
      end: vi.fn(async () => {
        events.push("end-fail");
        throw new Error("secondary close failure");
      }),
    });
    const originalError = new Error("primary query failure");

    await expect(
      withHyperdriveDb(
        FAKE_HYPERDRIVE_URL,
        async () => {
          events.push("query-fail");
          throw originalError;
        },
        {
          clientFactory: () => client,
          createDrizzle: () => ({}) as Database,
        },
      ),
    ).rejects.toBe(originalError);

    expect(events).toEqual(["on:error", "connect", "query-fail", "end-fail"]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});

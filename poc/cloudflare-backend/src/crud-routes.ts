import {
  createPostInputSchema,
  deletePostInputSchema,
  postIdSchema,
  updatePostInputSchema,
} from "@logeek/shared";
import { Hono, type Context } from "hono";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import {
  createDrizzlePostReadRepository,
  createPostReadService,
} from "../../../apps/backend/src/services/post-read-service";
import {
  createPost,
  deletePost,
  updatePost,
} from "../../../apps/backend/src/services/post-write-service";
import { parseJsonBody } from "../../../apps/backend/src/utils/parse-json-body";
import { validateInput } from "../../../apps/backend/src/utils/validate-input";
import type { PocAuthBindings } from "./auth";
import { withHyperdriveDb } from "./db-hyperdrive";
import { withNeonWsDb } from "./db-neon-ws";
import {
  cleanupExactTestTags,
  cleanupExactTestTagsInputSchema,
  getPostByIdPoc,
  inspectDbRecords,
  inspectDbRecordsInputSchema,
  probeCreatePostRollback,
  probeUpdatePostRollback,
} from "./poc-crud-extensions";
import {
  createPostNeon,
  deletePostNeon,
  listPostsNeon,
  updatePostNeon,
} from "./poc-neon-post-service";
import {
  createPostOpt,
  deletePostOpt,
  listPostsOpt,
  updatePostOpt,
  withHyperdriveDbNoSchema,
} from "./poc-opt-hyperdrive";
import { notifyPostCreatedBestEffort, type PostBroadcastHubBinding } from "./post-broadcast-hub";

export type CrudAppBindings = Env &
  PocAuthBindings &
  PostBroadcastHubBinding & {
    DATABASE_URL?: string;
    HYPERDRIVE?: Hyperdrive;
  };

const requireHyperdriveUrl = (c: Context<{ Bindings: CrudAppBindings }>): string => {
  const url = c.env.HYPERDRIVE?.connectionString?.trim();
  if (!url) {
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_SERVER_ERROR",
      message: "HYPERDRIVE バインディングが設定されていません",
    });
  }
  return url;
};

const requireDatabaseUrl = (c: Context<{ Bindings: CrudAppBindings }>): string => {
  const url = c.env.DATABASE_URL?.trim();
  if (!url) {
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_SERVER_ERROR",
      message: "DATABASE_URL が設定されていません",
    });
  }
  return url;
};

const attachPocHeaders = (
  c: Context<{ Bindings: CrudAppBindings }>,
  driver: "hyperdrive-pg-client" | "neon-serverless-ws",
  meta: { durationMs: number; connectionClosed: boolean },
): void => {
  c.header("X-Poc-Driver", driver);
  c.header("X-Poc-Duration-Ms", String(meta.durationMs));
  c.header("X-Poc-Connection-Closed", String(meta.connectionClosed));
};

export const createCrudRoutes = (): Hono<{ Bindings: CrudAppBindings }> => {
  const routes = new Hono<{ Bindings: CrudAppBindings }>();

  // =========================================================================
  // 1. Hyperdrive + pg.Client ルート
  //    作品登録・一覧・編集・削除は既存 apps/backend サービスをキャストなしで直接呼び出す
  // =========================================================================
  routes.get("/hyperdrive/posts", async (c) => {
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDb(url, async (db) => {
      const readService = createPostReadService(createDrizzlePostReadRepository(() => db));
      return readService.listPosts();
    });
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.get("/hyperdrive/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDb(url, (db) =>
      getPostByIdPoc(id, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.post("/hyperdrive/posts", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDb(url, (db) =>
      createPost(input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 201);
  });

  routes.patch("/hyperdrive/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDb(url, (db) =>
      updatePost(id, input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.delete("/hyperdrive/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { durationMs, connectionClosed } = await withHyperdriveDb(url, (db) =>
      deletePost(id, input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.body(null, 204);
  });

  routes.post("/hyperdrive/probes/rollback-create", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    await withHyperdriveDb(url, (db) => probeCreatePostRollback(input, db));
    return c.json({ ok: false }, 500);
  });

  routes.post("/hyperdrive/probes/rollback-update/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    await withHyperdriveDb(url, (db) => probeUpdatePostRollback(id, input, db));
    return c.json({ ok: false }, 500);
  });

  routes.post("/hyperdrive/probes/inspect", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(inspectDbRecordsInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDb(url, (db) =>
      inspectDbRecords(input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.post("/hyperdrive/probes/cleanup-tags", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(cleanupExactTestTagsInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDb(url, (db) =>
      cleanupExactTestTags(input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  // =========================================================================
  // 2. Neon WebSocket Pool ルート
  //    既存 schema.ts / AppError / @logeek/shared を直接再利用し、
  //    NeonDatabase<typeof schema> 型の PoC ラッパー経由で同一ロジックを実行する
  // =========================================================================
  routes.get("/neon-ws/posts", async (c) => {
    const url = requireDatabaseUrl(c);
    const { value, durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      listPostsNeon(db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.get("/neon-ws/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const url = requireDatabaseUrl(c);
    const { value, durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      getPostByIdPoc(id, db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.post("/neon-ws/posts", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    const { value, durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      createPostNeon(input, db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.json(value, 201);
  });

  routes.patch("/neon-ws/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    const { value, durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      updatePostNeon(id, input, db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.delete("/neon-ws/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    const { durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      deletePostNeon(id, input, db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.body(null, 204);
  });

  routes.post("/neon-ws/probes/rollback-create", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    await withNeonWsDb(url, (db) => probeCreatePostRollback(input, db));
    return c.json({ ok: false }, 500);
  });

  routes.post("/neon-ws/probes/rollback-update/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    await withNeonWsDb(url, (db) => probeUpdatePostRollback(id, input, db));
    return c.json({ ok: false }, 500);
  });

  routes.post("/neon-ws/probes/inspect", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(inspectDbRecordsInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    const { value, durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      inspectDbRecords(input, db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.post("/neon-ws/probes/cleanup-tags", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(cleanupExactTestTagsInputSchema, rawBody);
    const url = requireDatabaseUrl(c);
    const { value, durationMs, connectionClosed } = await withNeonWsDb(url, (db) =>
      cleanupExactTestTags(input, db),
    );
    attachPocHeaders(c, "neon-serverless-ws", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  // =========================================================================
  // 3. Step 4.5 最適化検証用 Hyperdrive + pg.Client ルート (/hyperdrive-opt/*)
  //    現行ベースライン (/hyperdrive/*) を温存したまま、改善を 1 つずつ適用して
  //    同一デプロイ環境・同一時間帯で前後比較できるようにする
  // =========================================================================
  routes.get("/hyperdrive-opt/posts", async (c) => {
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      listPostsOpt(db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.get("/hyperdrive-opt/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      getPostByIdPoc(id, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.post("/hyperdrive-opt/posts", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      createPostOpt(input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });

    // DB コミット完了後のみベストエフォート配信（配信失敗しても HTTP 201 応答へ影響させない）
    notifyPostCreatedBestEffort({
      hubNamespace: c.env.POST_BROADCAST_HUB,
      post: value,
      waitUntil: (promise) => {
        c.executionCtx.waitUntil(promise);
      },
    });

    return c.json(value, 201);
  });

  routes.patch("/hyperdrive-opt/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      updatePostOpt(id, input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.delete("/hyperdrive-opt/posts/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      deletePostOpt(id, input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.body(null, 204);
  });

  routes.post("/hyperdrive-opt/probes/rollback-create", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    await withHyperdriveDbNoSchema(url, (db) => probeCreatePostRollback(input, db));
    return c.json({ ok: false }, 500);
  });

  routes.post("/hyperdrive-opt/probes/rollback-update/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    await withHyperdriveDbNoSchema(url, (db) => probeUpdatePostRollback(id, input, db));
    return c.json({ ok: false }, 500);
  });

  routes.post("/hyperdrive-opt/probes/inspect", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(inspectDbRecordsInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      inspectDbRecords(input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  routes.post("/hyperdrive-opt/probes/cleanup-tags", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(cleanupExactTestTagsInputSchema, rawBody);
    const url = requireHyperdriveUrl(c);
    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(url, (db) =>
      cleanupExactTestTags(input, db),
    );
    attachPocHeaders(c, "hyperdrive-pg-client", { durationMs, connectionClosed });
    return c.json(value, 200);
  });

  return routes;
};

import {
  createPostInputSchema,
  deletePostInputSchema,
  postIdSchema,
  updatePostInputSchema,
  type PostResponse,
} from "@logeek/shared";
import { Hono } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { AppError } from "../errors/app-error";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import type { ExtractMetadataFn } from "../services/metadata-extractor";
import {
  commitPostCreationPhase1,
  commitPostUpdatePhase1,
  deletePost,
  enrichPostMetadataBestEffort,
  type CreatePostFn,
  type CreatePostResult,
  type CreatePostWithIdempotencyFn,
  type DeletePostFn,
  type UpdatePostFn,
} from "../services/post-write-service";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_REPLAYED_HEADER,
  parseIdempotencyKeyHeader,
} from "../utils/idempotency";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface PostsWriteRouteDeps {
  createPost?: CreatePostFn;
  createPostWithIdempotency?: CreatePostWithIdempotencyFn;
  updatePost?: UpdatePostFn;
  deletePost?: DeletePostFn;
  extractMetadata?: ExtractMetadataFn;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret">;
}

export const createPostsWriteRoutes = (deps: PostsWriteRouteDeps = {}): Hono<BackendAppEnv> => {
  const routes = new Hono<BackendAppEnv>();
  const internalAuth = createInternalAuthMiddleware({
    expectedSecret: deps.internalApiSecret,
    envReader: deps.envReader,
  });

  // 公開 GET ルートに影響しないよう書き込みメソッドのみに内部認証を適用する
  routes.post("/", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const idempotencyKey = parseIdempotencyKeyHeader(c.req.header(IDEMPOTENCY_KEY_HEADER));
    let result: CreatePostResult;

    if (deps.createPostWithIdempotency) {
      result = await deps.createPostWithIdempotency(input, { idempotencyKey });
    } else if (deps.createPost) {
      if (idempotencyKey !== undefined) {
        // 冪等性未対応の DI（deps.createPost のみ）で Idempotency-Key を黙って無視しない
        throw new AppError({
          statusCode: 500,
          code: "INTERNAL_SERVER_ERROR",
          message: "Idempotency-Key を処理できる登録ハンドラが構成されていません",
        });
      }
      result = { post: await deps.createPost(input), replayed: false };
    } else {
      // 作品登録と外部メタデータ抽出を別 DbRunner に分離し、GitHub 応答待ち中に Hyperdrive 接続を占有しない
      const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
      const { result: committed, tagVersion } = await runWithDb((db) =>
        commitPostCreationPhase1(input, db, { idempotencyKey }),
      );
      if (committed.replayed) {
        result = committed;
      } else {
        const enrichedPost = await enrichPostMetadataBestEffort(committed.post, runWithDb, {
          extractMetadata: deps.extractMetadata,
          expectedTagVersion: tagVersion,
        });
        // Idempotency-Key 指定時は #47 の応答同一性を保つため確定済みレスポンスをそのまま返す
        result = idempotencyKey !== undefined ? committed : { post: enrichedPost, replayed: false };
      }
    }

    if (result.replayed) {
      c.header(IDEMPOTENCY_REPLAYED_HEADER, "true");
    }
    return c.json(result.post, 201);
  });

  routes.patch("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    let updated: PostResponse;

    if (deps.updatePost) {
      updated = await deps.updatePost(id, input);
    } else {
      const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
      // 404 / 403 所有者検証と本文更新・旧自動タグ除去を先に確定してから外部取得を行う
      const {
        post: committed,
        tagVersion,
        urlChanged,
      } = await runWithDb((db) => commitPostUpdatePhase1(id, input, db));
      updated =
        input.url !== undefined
          ? await enrichPostMetadataBestEffort(committed, runWithDb, {
              extractMetadata: deps.extractMetadata,
              expectedTagVersion: tagVersion,
              allowClearAutoTags: !urlChanged && committed.tags.length > 0,
            })
          : committed;
    }
    return c.json(updated, 200);
  });

  routes.delete("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    if (deps.deletePost) {
      await deps.deletePost(id, input);
    } else {
      await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
        deletePost(id, input, db),
      );
    }
    return c.body(null, 204);
  });

  return routes;
};

export const postsWriteRoutes = createPostsWriteRoutes();

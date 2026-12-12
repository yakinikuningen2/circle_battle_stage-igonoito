import {
  createPostInputSchema,
  deletePostInputSchema,
  postIdSchema,
  updatePostInputSchema,
  type PostDiffEvent,
} from "@logeek/shared";
import { Hono, type Context } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { AppError } from "../errors/app-error";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import {
  buildPostDiffEvent,
  notifyPostEventBestEffort,
  type PostDiffEventInput,
} from "../realtime/post-events";
import {
  createPostWithIdempotency,
  deletePost,
  updatePost,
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

export type PostEventNotifier = (event: PostDiffEvent) => Promise<void> | void;

export interface PostsWriteRouteDeps {
  createPost?: CreatePostFn;
  createPostWithIdempotency?: CreatePostWithIdempotencyFn;
  updatePost?: UpdatePostFn;
  deletePost?: DeletePostFn;
  notifyPostEvent?: PostEventNotifier;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret">;
}

const resolveWaitUntil = (
  c: Context<BackendAppEnv>,
): ((promise: Promise<unknown>) => void) | undefined => {
  try {
    return c.executionCtx.waitUntil.bind(c.executionCtx);
  } catch {
    return undefined;
  }
};

const dispatchPostEventBestEffort = (
  c: Context<BackendAppEnv>,
  deps: PostsWriteRouteDeps,
  eventInput: PostDiffEventInput,
): void => {
  let event: PostDiffEvent;
  try {
    event = buildPostDiffEvent(eventInput);
  } catch (error: unknown) {
    console.error("Failed to build post broadcast event (DB commit already succeeded)", {
      name: error instanceof Error ? error.name : "UnknownError",
    });
    return;
  }

  const waitUntil = resolveWaitUntil(c);

  if (deps.notifyPostEvent) {
    const customTask = Promise.resolve()
      .then(() => deps.notifyPostEvent?.(event))
      .catch((error: unknown) => {
        console.error("Post event broadcast failed (DB commit already succeeded)", {
          name: error instanceof Error ? error.name : "UnknownError",
        });
      });

    if (waitUntil) {
      try {
        waitUntil(customTask);
        return;
      } catch {
        // fallback to unawaited background promise
      }
    }
    void customTask;
    return;
  }

  notifyPostEventBestEffort({
    hubNamespace: c.env?.POST_BROADCAST_HUB,
    event,
    waitUntil,
  });
};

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
      result = await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
        createPostWithIdempotency(input, db, { idempotencyKey }),
      );
    }

    if (result.replayed) {
      c.header(IDEMPOTENCY_REPLAYED_HEADER, "true");
    } else {
      // Idempotency-Key 再送時は既存登録の重複配信を防ぐため通知しない（#47 / #16）
      dispatchPostEventBestEffort(c, deps, { type: "post.created", post: result.post });
    }
    return c.json(result.post, 201);
  });

  routes.patch("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id")).toLowerCase();
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const updated = deps.updatePost
      ? await deps.updatePost(id, input)
      : await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
          updatePost(id, input, db),
        );
    dispatchPostEventBestEffort(c, deps, { type: "post.updated", post: updated });
    return c.json(updated, 200);
  });

  routes.delete("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id")).toLowerCase();
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    if (deps.deletePost) {
      await deps.deletePost(id, input);
    } else {
      await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
        deletePost(id, input, db),
      );
    }
    dispatchPostEventBestEffort(c, deps, { type: "post.deleted", postId: id });
    return c.body(null, 204);
  });

  return routes;
};

export const postsWriteRoutes = createPostsWriteRoutes();

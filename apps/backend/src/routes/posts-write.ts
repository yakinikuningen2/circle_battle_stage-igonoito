import {
  createPostInputSchema,
  deletePostInputSchema,
  postIdSchema,
  updatePostInputSchema,
  type PostDiffEvent,
  type PostResponse,
  type UpdatePostInput,
} from "@logeek/shared";
import { Hono, type Context } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { AppError } from "../errors/app-error";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import type { ExtractMetadataFn } from "../services/metadata-extractor";
import {
  buildPostDiffEvent,
  notifyPostEventBestEffort,
  type PostDiffEventInput,
} from "../realtime/post-events";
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
import {
  nodeRuntimeEnvReader,
  type BackendAppEnv,
  type BackendBindings,
  type RuntimeEnvReader,
} from "../types/bindings";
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
  extractMetadata?: ExtractMetadataFn;
  githubToken?: string;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret"> &
    Partial<Pick<RuntimeEnvReader, "getGithubToken">>;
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

export async function updateGalleryPost(
  c: Context<BackendAppEnv>,
  deps: PostsWriteRouteDeps,
  id: string,
  input: UpdatePostInput,
): Promise<PostResponse> {
  let updated: PostResponse;

  if (deps.updatePost) {
    updated = await deps.updatePost(id, input);
  } else {
    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const githubToken =
      deps.githubToken ?? (deps.envReader ?? nodeRuntimeEnvReader).getGithubToken?.(c.env);
    // 404 / 403 所有者検証と本文更新・旧自動タグ除去を先に確定してから外部取得を行う
    const {
      post: committed,
      tagVersion,
      urlChanged,
      authorGithubUsername,
      publicAuthor,
      authorLookupFailed,
      canRefreshAuthor,
    } = await runWithDb((db) => commitPostUpdatePhase1(id, input, db));
    updated =
      input.url !== undefined
        ? await enrichPostMetadataBestEffort(committed, runWithDb, {
            extractMetadata: deps.extractMetadata,
            expectedTagVersion: tagVersion,
            allowClearAutoTags: !urlChanged && committed.tags.length > 0,
            allowClearOgp: !urlChanged && committed.ogpImageUrl !== null,
            authorDiscordId: input.authorDiscordId,
            authorGithubUsername,
            publicAuthor,
            authorLookupFailed,
            canRefreshAuthor,
            githubToken,
          })
        : committed;
  }
  dispatchPostEventBestEffort(c, deps, { type: "post.updated", post: updated });
  return updated;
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
    let announced: PostResponse | undefined;
    let result: CreatePostResult;
    let eventPost: PostResponse | undefined;

    if (deps.createPostWithIdempotency) {
      result = await deps.createPostWithIdempotency(input, { idempotencyKey });
      eventPost = result.post;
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
      eventPost = result.post;
    } else {
      // 作品登録と外部メタデータ抽出を別 DbRunner に分離し、GitHub 応答待ち中に Hyperdrive 接続を占有しない
      const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
      const githubToken =
        deps.githubToken ?? (deps.envReader ?? nodeRuntimeEnvReader).getGithubToken?.(c.env);
      const {
        result: committed,
        tagVersion,
        authorGithubUsername,
        publicAuthor,
        authorLookupFailed,
        canRefreshAuthor,
      } = await runWithDb((db) => commitPostCreationPhase1(input, db, { idempotencyKey }));
      if (committed.replayed || committed.post.completedExistingPost) {
        result = committed;
        eventPost =
          publicAuthor !== undefined && committed.post.author === undefined
            ? { ...committed.post, author: publicAuthor }
            : committed.post;
      } else {
        if (input.challengeId && committed.post.prompt) {
          // Idempotency-Key 付きの Phase 1 では responsePayload 固定のため committed.post に author が
          // 未付与の場合があるが、即時配信する post.created には判明済みの公開プロフィールを載せる
          announced =
            publicAuthor !== undefined && committed.post.author === undefined
              ? { ...committed.post, author: publicAuthor }
              : committed.post;
          dispatchPostEventBestEffort(c, deps, {
            type: "post.created",
            post: announced,
            completedChallengeId: input.challengeId,
          });
        }
        const enrichedPost = await enrichPostMetadataBestEffort(committed.post, runWithDb, {
          extractMetadata: deps.extractMetadata,
          expectedTagVersion: tagVersion,
          authorDiscordId: input.authorDiscordId,
          authorGithubUsername,
          publicAuthor,
          authorLookupFailed,
          canRefreshAuthor,
          githubToken,
        });
        // Idempotency-Key 指定時は #47 の応答同一性を保つため確定済みレスポンスをそのまま返す
        result = idempotencyKey !== undefined ? committed : { post: enrichedPost, replayed: false };
        eventPost = enrichedPost;
      }
    }

    if (result.replayed) {
      c.header(IDEMPOTENCY_REPLAYED_HEADER, "true");
      if (input.challengeId && result.post.prompt)
        dispatchPostEventBestEffort(c, deps, { type: "challenges.changed" });
    } else if (result.post.completedExistingPost) {
      // A completion-only request changes an existing work; do not broadcast a fake creation.
      const { completedExistingPost: _, ...updatedPost } = eventPost ?? result.post;
      dispatchPostEventBestEffort(c, deps, { type: "post.updated", post: updatedPost });
      dispatchPostEventBestEffort(c, deps, { type: "challenges.changed" });
    } else if (announced) {
      if (eventPost && JSON.stringify(eventPost) !== JSON.stringify(announced))
        dispatchPostEventBestEffort(c, deps, { type: "post.updated", post: eventPost });
    } else {
      // Idempotency-Key 再送時は既存登録の重複配信を防ぐため通知せず、初回登録時は自動タグ反映後を配信する（#47 / #16）
      dispatchPostEventBestEffort(c, deps, {
        type: "post.created",
        post: eventPost ?? result.post,
        ...(result.post.prompt && input.challengeId
          ? { completedChallengeId: input.challengeId }
          : {}),
      });
    }
    return c.json(result.post, 201);
  });

  routes.patch("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id")).toLowerCase();
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const updated = await updateGalleryPost(c, deps, id, input);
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

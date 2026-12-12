import {
  postResponseSchema,
  type CreatePostInput,
  type DeletePostInput,
  type PostResponse,
  type UpdatePostInput,
} from "@logeek/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { postIdempotencyKeys, postTags, posts, tags } from "../db/schema";
import { AppError } from "../errors/app-error";
import {
  computeCreatePostRequestHash,
  IDEMPOTENCY_KEY_TTL_MS,
  validateIdempotencyKey,
} from "../utils/idempotency";

export interface CreatePostResult {
  post: PostResponse;
  replayed: boolean;
}

export interface CreatePostOptions {
  idempotencyKey?: string;
  now?: () => Date;
}

export type CreatePostFn = (input: CreatePostInput) => Promise<PostResponse>;
export type CreatePostWithIdempotencyFn = (
  input: CreatePostInput,
  options?: CreatePostOptions,
) => Promise<CreatePostResult>;
export type UpdatePostFn = (id: string, input: UpdatePostInput) => Promise<PostResponse>;
export type DeletePostFn = (id: string, input: DeletePostInput) => Promise<void>;

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const attachTagsToPost = async (
  tx: Transaction,
  postId: string,
  uniqueTags: string[],
): Promise<void> => {
  if (uniqueTags.length === 0) {
    return;
  }

  await tx
    .insert(tags)
    .values(uniqueTags.map((name) => ({ name })))
    .onConflictDoNothing({ target: tags.name });

  const savedTags = await tx
    .select({ id: tags.id, name: tags.name })
    .from(tags)
    .where(inArray(tags.name, uniqueTags));

  const tagIdByName = new Map(savedTags.map((tag) => [tag.name, tag.id]));
  const postTagValues = uniqueTags.map((name) => {
    const tagId = tagIdByName.get(name);
    if (!tagId) {
      throw new Error("Failed to resolve inserted tag");
    }
    return {
      postId,
      tagId,
    };
  });

  await tx.insert(postTags).values(postTagValues).onConflictDoNothing();
};

const toPostResponse = (post: typeof posts.$inferSelect, tagNames: string[]): PostResponse => ({
  id: post.id,
  title: post.title,
  url: post.url,
  comment: post.comment,
  status: post.status,
  tags: tagNames,
  ogpImageUrl: post.ogpImageUrl ?? null,
  createdAt: post.createdAt.toISOString(),
  updatedAt: post.updatedAt.toISOString(),
});

const resolveMonotonicUpdatedAt = (previousUpdatedAt: Date): Date => {
  const now = new Date();
  return now.getTime() <= previousUpdatedAt.getTime()
    ? new Date(previousUpdatedAt.getTime() + 1)
    : now;
};

const insertPostAndTagsInTx = async (
  tx: Transaction,
  input: CreatePostInput,
): Promise<PostResponse> => {
  const uniqueTags = Array.from(new Set(input.tags));

  const [createdPost] = await tx
    .insert(posts)
    .values({
      title: input.title,
      url: input.url,
      comment: input.comment,
      status: input.status,
      authorDiscordId: input.authorDiscordId,
    })
    .returning();

  if (!createdPost) {
    throw new Error("Failed to insert post");
  }

  await attachTagsToPost(tx, createdPost.id, uniqueTags);

  return postResponseSchema.parse(toPostResponse(createdPost, uniqueTags));
};

export const createPost = async (
  input: CreatePostInput,
  db: Database = getDb(),
): Promise<PostResponse> => {
  return db.transaction((tx) => insertPostAndTagsInTx(tx, input));
};

/**
 * 冪等性キー（Idempotency-Key）付きの作品登録を単一トランザクションで原子的に実行する。
 *
 * - キー未指定時は既存の createPost と同一経路で新規登録する（Node.js Bot 後方互換）。
 * - 同一キーの競合制御は PostgreSQL の READ COMMITTED 分離レベルを前提とする：
 *   先行トランザクションが COMMIT / ROLLBACK するまで INSERT ... ON CONFLICT DO NOTHING が待機し、
 *   先行 COMMIT 後に 0 行返却となった直後の SELECT が最新スナップショットで確定済み行を参照できる。
 * - 保持期限は 24 時間とするが定期パージは実装せず、手動／週次パージ（#49）後の重複排除は保証しない。
 */
export const createPostWithIdempotency = async (
  input: CreatePostInput,
  db: Database = getDb(),
  options: CreatePostOptions = {},
): Promise<CreatePostResult> => {
  if (options.idempotencyKey === undefined) {
    const post = await createPost(input, db);
    return { post, replayed: false };
  }

  const key = validateIdempotencyKey(options.idempotencyKey);
  const requestHash = computeCreatePostRequestHash(input);
  const now = options.now ? options.now() : new Date();
  const expiresAt = new Date(now.getTime() + IDEMPOTENCY_KEY_TTL_MS);

  return db.transaction(
    async (tx) => {
      const reserved = await tx
        .insert(postIdempotencyKeys)
        .values({
          key,
          requestHash,
          postId: null,
          responsePayload: null,
          expiresAt,
        })
        .onConflictDoNothing({ target: postIdempotencyKeys.key })
        .returning({ key: postIdempotencyKeys.key });

      if (reserved.length === 0) {
        // READ COMMITTED 下で先行トランザクションの確定済み行を取得する
        const [existing] = await tx
          .select({
            key: postIdempotencyKeys.key,
            requestHash: postIdempotencyKeys.requestHash,
            postId: postIdempotencyKeys.postId,
            responsePayload: postIdempotencyKeys.responsePayload,
          })
          .from(postIdempotencyKeys)
          .where(eq(postIdempotencyKeys.key, key));

        if (!existing) {
          // ON CONFLICT 後に既存行を取得できない異常時は安全に失敗させ、暗黙の新規登録を行わない
          throw new Error("Failed to load existing idempotency key record");
        }

        if (existing.requestHash !== requestHash) {
          throw new AppError({
            statusCode: 409,
            code: "CONFLICT",
            message: "同一の冪等性キーで異なる内容のリクエストが送信されました",
          });
        }

        const parsedResponse = postResponseSchema.safeParse(existing.responsePayload);
        if (!parsedResponse.success) {
          throw new Error("Stored idempotency response payload is invalid");
        }

        if (existing.postId === null) {
          throw new AppError({
            statusCode: 409,
            code: "CONFLICT",
            message: "この冪等性キーに対応する作品はすでに削除されています",
          });
        }

        if (parsedResponse.data.id !== existing.postId) {
          throw new Error("Stored idempotency response payload does not match post_id");
        }

        return { post: parsedResponse.data, replayed: true };
      }

      if (reserved.length !== 1) {
        throw new Error("Unexpected idempotency key reservation count");
      }

      const post = await insertPostAndTagsInTx(tx, input);

      // CHECK 制約（post_idempotency_keys_post_id_payload_check）と整合させるため、
      // post_id と Zod 検証済み response_payload を同一 UPDATE で設定する
      const finalized = await tx
        .update(postIdempotencyKeys)
        .set({
          postId: post.id,
          responsePayload: post,
        })
        .where(eq(postIdempotencyKeys.key, key))
        .returning({ key: postIdempotencyKeys.key });

      if (finalized.length !== 1) {
        throw new Error("Failed to finalize idempotency key record");
      }

      return { post, replayed: false };
    },
    { isolationLevel: "read committed" },
  );
};

export const updatePost = async (
  rawId: string,
  input: UpdatePostInput,
  db: Database = getDb(),
): Promise<PostResponse> => {
  const id = rawId.toLowerCase();
  return db.transaction(async (tx) => {
    // 同一作品への同時 PATCH / DELETE を直列化し、所有者確認後の競合を防ぐ
    const [existingPost] = await tx.select().from(posts).where(eq(posts.id, id)).for("update");

    if (!existingPost) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }

    if (existingPost.authorDiscordId !== input.authorDiscordId) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "この作品を編集する権限がありません",
      });
    }

    const updateValues: Partial<typeof posts.$inferInsert> = {
      updatedAt: resolveMonotonicUpdatedAt(existingPost.updatedAt),
    };
    if (input.title !== undefined) {
      updateValues.title = input.title;
    }
    if (input.url !== undefined) {
      updateValues.url = input.url;
    }
    if (input.comment !== undefined) {
      updateValues.comment = input.comment;
    }
    if (input.status !== undefined) {
      updateValues.status = input.status;
    }

    const [updatedPost] = await tx
      .update(posts)
      .set(updateValues)
      .where(and(eq(posts.id, id), eq(posts.authorDiscordId, input.authorDiscordId)))
      .returning();

    if (!updatedPost) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }

    let responseTags: string[];
    if (input.tags !== undefined) {
      const uniqueTags = Array.from(new Set(input.tags)).sort((a, b) => a.localeCompare(b));
      await tx.delete(postTags).where(eq(postTags.postId, id));
      await attachTagsToPost(tx, id, uniqueTags);
      responseTags = uniqueTags;
    } else {
      const existingTags = await tx
        .select({ name: tags.name })
        .from(postTags)
        .innerJoin(tags, eq(postTags.tagId, tags.id))
        .where(eq(postTags.postId, id))
        .orderBy(asc(tags.name));
      responseTags = existingTags.map((row) => row.name);
    }

    return toPostResponse(updatedPost, responseTags);
  });
};

export const deletePost = async (
  rawId: string,
  input: DeletePostInput,
  db: Database = getDb(),
): Promise<void> => {
  const id = rawId.toLowerCase();
  await db.transaction(async (tx) => {
    const [existingPost] = await tx
      .select({ id: posts.id, authorDiscordId: posts.authorDiscordId })
      .from(posts)
      .where(eq(posts.id, id))
      .for("update");

    if (!existingPost) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }

    if (existingPost.authorDiscordId !== input.authorDiscordId) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "この作品を削除する権限がありません",
      });
    }

    const deleted = await tx
      .delete(posts)
      .where(and(eq(posts.id, id), eq(posts.authorDiscordId, input.authorDiscordId)))
      .returning({ id: posts.id });

    if (deleted.length === 0) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }
  });
};

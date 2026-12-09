import {
  postsListResponseSchema,
  type CreatePostInput,
  type DeletePostInput,
  type PostResponse,
  type PostStatus,
  type PostsListResponse,
  type UpdatePostInput,
} from "@logeek/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { postTags, posts, tags } from "../../../apps/backend/src/db/schema";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import type { NeonWsDatabase } from "./db-neon-ws";

/**
 * 【PoC 独自実装（Neon WebSocket Pool 型専用ラッパー）】
 *
 * 既存 apps/backend/src/db/client.ts は `export type Database = NodePgDatabase<typeof schema>` と
 * node-postgres 固有型に狭められているため、既存ファイルを変更せずかつ `any` / `as unknown` 等の
 * 強制キャストを避ける目的で、NeonDatabase<typeof schema> 型のサービス関数を PoC 内に配置している。
 *
 * スキーマ（schema.ts）・AppError・Zod スキーマ（@logeek/shared）は既存コードを直接 import し、
 * SQL・FOR UPDATE 排他制御・所有者制限・タグ処理・レスポンス整形は既存
 * post-read-service.ts / post-write-service.ts と完全同一のロジックを実行する。
 *
 * 本番移行時に Neon WebSocket Pool を採用する場合は、apps/backend/src/db/client.ts の Database 型を
 * `PgDatabase<PgQueryResultHKT, typeof schema>` へ一般化することで本ファイルは不要になる。
 */

type NeonTransaction = Parameters<Parameters<NeonWsDatabase["transaction"]>[0]>[0];

interface GroupedPostAccumulator {
  id: string;
  title: string;
  url: string;
  comment: string;
  status: PostStatus;
  tags: string[];
  ogpImageUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

const attachTagsToPostNeon = async (
  tx: NeonTransaction,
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

export const listPostsNeon = async (db: NeonWsDatabase): Promise<PostsListResponse> => {
  const rows = await db
    .select({
      id: posts.id,
      title: posts.title,
      url: posts.url,
      comment: posts.comment,
      status: posts.status,
      ogpImageUrl: posts.ogpImageUrl,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      tagName: tags.name,
    })
    .from(posts)
    .leftJoin(postTags, eq(posts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .orderBy(desc(posts.createdAt), desc(posts.id), asc(tags.name));

  if (rows.length === 0) {
    return { posts: [] };
  }

  const postsById = new Map<string, GroupedPostAccumulator>();
  for (const row of rows) {
    let entry = postsById.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        title: row.title,
        url: row.url,
        comment: row.comment,
        status: row.status,
        tags: [],
        ogpImageUrl: row.ogpImageUrl,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
      postsById.set(row.id, entry);
    }
    if (row.tagName !== null && !entry.tags.includes(row.tagName)) {
      entry.tags.push(row.tagName);
    }
  }

  return postsListResponseSchema.parse({ posts: Array.from(postsById.values()) });
};

export const createPostNeon = async (
  input: CreatePostInput,
  db: NeonWsDatabase,
): Promise<PostResponse> => {
  const uniqueTags = Array.from(new Set(input.tags));

  return db.transaction(async (tx) => {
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

    await attachTagsToPostNeon(tx, createdPost.id, uniqueTags);

    return toPostResponse(createdPost, uniqueTags);
  });
};

export const updatePostNeon = async (
  id: string,
  input: UpdatePostInput,
  db: NeonWsDatabase,
): Promise<PostResponse> => {
  return db.transaction(async (tx) => {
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
      updatedAt: new Date(),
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
      await attachTagsToPostNeon(tx, id, uniqueTags);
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

export const deletePostNeon = async (
  id: string,
  input: DeletePostInput,
  db: NeonWsDatabase,
): Promise<void> => {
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

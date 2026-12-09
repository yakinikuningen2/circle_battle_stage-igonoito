import {
  postResponseSchema,
  tagNameSchema,
  type CreatePostInput,
  type PostResponse,
  type UpdatePostInput,
} from "@logeek/shared";
import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { z } from "zod";
import * as schema from "../../../apps/backend/src/db/schema";
import { postTags, posts, tags } from "../../../apps/backend/src/db/schema";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import { RollbackProbeError } from "./db-errors";

/**
 * 【PoC 独自実装（既存 apps/backend に未実装・または検証専用の機能）】
 *
 * - getPostById: 作品詳細取得（既存 apps/backend には GET /api/posts/:id が未実装のため PoC 独自実装）
 * - probeCreatePostRollback / probeUpdatePostRollback: トランザクション途中失敗時の実データロールバック検証フック
 * - inspectDbRecords: ロールバックおよび ON DELETE CASCADE 後の posts / tags / post_tags 実レコード読み取り検証
 * - cleanupExactTestTags: 今回作成した poc-s4- プレフィックスかつ未参照の指定タグ名のみピンポイント削除（一括削除不可）
 *
 * ジェネリック型 `PgDatabase<TQueryResult, typeof schema>` により、
 * Hyperdrive（NodePgDatabase）と Neon WS Pool（NeonDatabase）の双方から
 * `any` / `as unknown` なしで直接呼び出せる。
 */

export type GenericPgDatabase<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
> = PgDatabase<TQueryResult, TSchema>;

export const inspectDbRecordsInputSchema = z.object({
  postId: z.string().uuid().optional(),
  tagNames: z.array(tagNameSchema).max(20).default([]),
});

export type InspectDbRecordsInput = z.infer<typeof inspectDbRecordsInputSchema>;

export const cleanupExactTestTagsInputSchema = z.object({
  tagNames: z
    .array(
      tagNameSchema.refine((name) => name.startsWith("poc-s4-"), {
        message: "削除対象は poc-s4- プレフィックスの検証タグに限定されます",
      }),
    )
    .min(1)
    .max(20),
});

export type CleanupExactTestTagsInput = z.infer<typeof cleanupExactTestTagsInputSchema>;

export interface InspectDbRecordsResult {
  postExists: boolean | null;
  postTitle: string | null;
  postComment: string | null;
  postStatus: string | null;
  postTagLinkCount: number | null;
  postTagNames: string[] | null;
  existingTagNames: string[];
}

export const getPostByIdPoc = async <
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  id: string,
  db: GenericPgDatabase<TQueryResult, TSchema>,
): Promise<PostResponse> => {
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
    .where(eq(posts.id, id))
    .orderBy(asc(tags.name));

  const first = rows[0];
  if (!first) {
    throw new AppError({
      statusCode: 404,
      code: "NOT_FOUND",
      message: "指定された作品が見つかりません",
    });
  }

  const tagNames: string[] = [];
  for (const row of rows) {
    if (row.tagName !== null && !tagNames.includes(row.tagName)) {
      tagNames.push(row.tagName);
    }
  }

  return postResponseSchema.parse({
    id: first.id,
    title: first.title,
    url: first.url,
    comment: first.comment,
    status: first.status,
    tags: tagNames,
    ogpImageUrl: first.ogpImageUrl,
    createdAt: first.createdAt.toISOString(),
    updatedAt: first.updatedAt.toISOString(),
  });
};

export const probeCreatePostRollback = async <
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  input: CreatePostInput,
  db: GenericPgDatabase<TQueryResult, TSchema>,
): Promise<never> => {
  const uniqueTags = Array.from(new Set(input.tags));

  await db.transaction(async (tx) => {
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
      throw new Error("Failed to insert post in rollback probe");
    }

    if (uniqueTags.length > 0) {
      await tx
        .insert(tags)
        .values(uniqueTags.map((name) => ({ name })))
        .onConflictDoNothing({ target: tags.name });

      const savedTags = await tx
        .select({ id: tags.id, name: tags.name })
        .from(tags)
        .where(inArray(tags.name, uniqueTags));

      const tagIdByName = new Map(savedTags.map((t) => [t.name, t.id]));
      const postTagValues = uniqueTags.map((name) => {
        const tagId = tagIdByName.get(name);
        if (!tagId) {
          throw new Error("Failed to resolve inserted tag in rollback probe");
        }
        return { postId: createdPost.id, tagId };
      });

      await tx.insert(postTags).values(postTagValues).onConflictDoNothing();
    }

    // posts / tags / post_tags すべてへ書き込み完了した直後に失敗させ、ロールバックを強制する
    throw new RollbackProbeError({
      rolledBackPostId: createdPost.id,
      rolledBackTags: uniqueTags,
    });
  });

  throw new Error("Unreachable after rollback probe");
};

export const probeUpdatePostRollback = async <
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  id: string,
  input: UpdatePostInput,
  db: GenericPgDatabase<TQueryResult, TSchema>,
): Promise<never> => {
  await db.transaction(async (tx) => {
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
    if (input.title !== undefined) updateValues.title = input.title;
    if (input.url !== undefined) updateValues.url = input.url;
    if (input.comment !== undefined) updateValues.comment = input.comment;
    if (input.status !== undefined) updateValues.status = input.status;

    await tx
      .update(posts)
      .set(updateValues)
      .where(and(eq(posts.id, id), eq(posts.authorDiscordId, input.authorDiscordId)));

    const newTags = input.tags !== undefined ? Array.from(new Set(input.tags)) : [];
    if (input.tags !== undefined) {
      await tx.delete(postTags).where(eq(postTags.postId, id));
      if (newTags.length > 0) {
        await tx
          .insert(tags)
          .values(newTags.map((name) => ({ name })))
          .onConflictDoNothing({ target: tags.name });

        const savedTags = await tx
          .select({ id: tags.id, name: tags.name })
          .from(tags)
          .where(inArray(tags.name, newTags));

        const tagIdByName = new Map(savedTags.map((t) => [t.name, t.id]));
        const postTagValues = newTags.map((name) => {
          const tagId = tagIdByName.get(name);
          if (!tagId) {
            throw new Error("Failed to resolve inserted tag in update rollback probe");
          }
          return { postId: id, tagId };
        });

        await tx.insert(postTags).values(postTagValues).onConflictDoNothing();
      }
    }

    throw new RollbackProbeError({
      rolledBackPostId: id,
      rolledBackTags: newTags,
    });
  });

  throw new Error("Unreachable after update rollback probe");
};

export const inspectDbRecords = async <
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  input: InspectDbRecordsInput,
  db: GenericPgDatabase<TQueryResult, TSchema>,
): Promise<InspectDbRecordsResult> => {
  let postExists: boolean | null = null;
  let postTitle: string | null = null;
  let postComment: string | null = null;
  let postStatus: string | null = null;
  let postTagLinkCount: number | null = null;
  let postTagNames: string[] | null = null;

  if (input.postId !== undefined) {
    const [postRow] = await db
      .select({
        id: posts.id,
        title: posts.title,
        comment: posts.comment,
        status: posts.status,
      })
      .from(posts)
      .where(eq(posts.id, input.postId));

    postExists = postRow !== undefined;
    postTitle = postRow?.title ?? null;
    postComment = postRow?.comment ?? null;
    postStatus = postRow?.status ?? null;

    const linkRows = await db
      .select({ name: tags.name })
      .from(postTags)
      .innerJoin(tags, eq(postTags.tagId, tags.id))
      .where(eq(postTags.postId, input.postId))
      .orderBy(asc(tags.name));

    postTagLinkCount = linkRows.length;
    postTagNames = linkRows.map((r) => r.name);
  }

  let existingTagNames: string[] = [];
  if (input.tagNames.length > 0) {
    const tagRows = await db
      .select({ name: tags.name })
      .from(tags)
      .where(inArray(tags.name, input.tagNames))
      .orderBy(asc(tags.name));
    existingTagNames = tagRows.map((r) => r.name);
  }

  return {
    postExists,
    postTitle,
    postComment,
    postStatus,
    postTagLinkCount,
    postTagNames,
    existingTagNames,
  };
};

export const cleanupExactTestTags = async <
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  input: CleanupExactTestTagsInput,
  db: GenericPgDatabase<TQueryResult, TSchema>,
): Promise<{ deletedTagNames: string[] }> => {
  // 厳密に指定された poc-s4- タグのうち、post_tags に紐付けが残っていないものだけ削除する
  const deleted = await db
    .delete(tags)
    .where(
      and(
        inArray(tags.name, input.tagNames),
        notExists(
          db.select({ postId: postTags.postId }).from(postTags).where(eq(postTags.tagId, tags.id)),
        ),
      ),
    )
    .returning({ name: tags.name });

  return {
    deletedTagNames: deleted.map((r) => r.name).sort((a, b) => a.localeCompare(b)),
  };
};

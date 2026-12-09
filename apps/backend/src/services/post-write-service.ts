import type {
  CreatePostInput,
  DeletePostInput,
  PostResponse,
  UpdatePostInput,
} from "@logeek/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { postTags, posts, tags } from "../db/schema";
import { AppError } from "../errors/app-error";

export type CreatePostFn = (input: CreatePostInput) => Promise<PostResponse>;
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

export const createPost = async (
  input: CreatePostInput,
  db: Database = getDb(),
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

    await attachTagsToPost(tx, createdPost.id, uniqueTags);

    return toPostResponse(createdPost, uniqueTags);
  });
};

export const updatePost = async (
  id: string,
  input: UpdatePostInput,
  db: Database = getDb(),
): Promise<PostResponse> => {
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
  id: string,
  input: DeletePostInput,
  db: Database = getDb(),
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

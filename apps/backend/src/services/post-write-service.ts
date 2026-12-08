import type { CreatePostInput, PostResponse } from "@logeek/shared";
import { inArray } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { postTags, posts, tags } from "../db/schema";

export type CreatePostFn = (input: CreatePostInput) => Promise<PostResponse>;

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

    if (uniqueTags.length > 0) {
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
          postId: createdPost.id,
          tagId,
        };
      });

      await tx.insert(postTags).values(postTagValues).onConflictDoNothing();
    }

    return {
      id: createdPost.id,
      title: createdPost.title,
      url: createdPost.url,
      comment: createdPost.comment,
      status: createdPost.status,
      tags: uniqueTags,
      ogpImageUrl: createdPost.ogpImageUrl ?? null,
      createdAt: createdPost.createdAt.toISOString(),
      updatedAt: createdPost.updatedAt.toISOString(),
    };
  });
};

import { z } from "zod";

export const POST_STATUSES = ["wip", "published"] as const;

export const postStatusSchema = z.enum(POST_STATUSES);

export const httpUrlSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_string,
        validation: "url",
        message: "有効なURLを入力してください",
      });
      return;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "URLはhttpまたはhttpsスキームのみ許可されています",
      });
    }
  });

export const tagNameSchema = z
  .string()
  .trim()
  .min(1, "タグ名は1文字以上で入力してください")
  .max(30, "タグ名は30文字以内で入力してください");

export const postIdSchema = z.string().uuid("有効な作品IDを指定してください");

const postTitleSchema = z
  .string()
  .trim()
  .min(1, "タイトルは必須です")
  .max(100, "タイトルは100文字以内で入力してください");

const postCommentSchema = z.string().trim().max(500, "コメントは500文字以内で入力してください");

const postTagsSchema = z.array(tagNameSchema).max(10, "タグは10個以内で指定してください");

const authorDiscordIdSchema = z.string().trim().min(1, "投稿者IDは必須です").max(64);

export const createPostInputSchema = z.object({
  title: postTitleSchema,
  url: httpUrlSchema,
  comment: postCommentSchema.default(""),
  status: postStatusSchema.default("wip"),
  tags: postTagsSchema.default([]),
  authorDiscordId: authorDiscordIdSchema,
});

export const updatePostInputSchema = z
  .object({
    title: postTitleSchema.optional(),
    url: httpUrlSchema.optional(),
    comment: postCommentSchema.optional(),
    status: postStatusSchema.optional(),
    tags: postTagsSchema.optional(),
    authorDiscordId: authorDiscordIdSchema,
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.url !== undefined ||
      value.comment !== undefined ||
      value.status !== undefined ||
      value.tags !== undefined,
    {
      message: "更新する項目を1つ以上指定してください",
    },
  );

export const deletePostInputSchema = z.object({
  authorDiscordId: authorDiscordIdSchema,
});

export const authorPostsQueryInputSchema = z.object({
  authorDiscordId: authorDiscordIdSchema,
  limit: z.number().int().min(1).max(25).optional(),
});

export const postResponseSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  url: httpUrlSchema,
  comment: z.string(),
  status: postStatusSchema,
  tags: z.array(tagNameSchema),
  ogpImageUrl: httpUrlSchema.nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const postsListResponseSchema = z.object({
  posts: z.array(postResponseSchema),
});

export const ownedPostResponseSchema = postResponseSchema.extend({
  manualTags: z.array(tagNameSchema),
});

export const authorPostsListResponseSchema = postsListResponseSchema.extend({
  hasMore: z.boolean(),
});

export type PostStatus = z.infer<typeof postStatusSchema>;
export type CreatePostInput = z.infer<typeof createPostInputSchema>;
export type UpdatePostInput = z.infer<typeof updatePostInputSchema>;
export type DeletePostInput = z.infer<typeof deletePostInputSchema>;
export type AuthorPostsQueryInput = z.infer<typeof authorPostsQueryInputSchema>;
export type PostResponse = z.infer<typeof postResponseSchema>;
export type OwnedPostResponse = z.infer<typeof ownedPostResponseSchema>;
export type PostsListResponse = z.infer<typeof postsListResponseSchema>;
export type AuthorPostsListResponse = z.infer<typeof authorPostsListResponseSchema>;

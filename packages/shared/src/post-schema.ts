import { z } from "zod";

export const POST_STATUSES = ["wip", "published"] as const;

export const postStatusSchema = z.enum(POST_STATUSES);

const isAllowedHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

export const httpUrlSchema = z
  .string()
  .trim()
  .url("有効なURLを入力してください")
  .refine(isAllowedHttpUrl, {
    message: "URLはhttpまたはhttpsスキームのみ許可されています",
  });

export const tagNameSchema = z
  .string()
  .trim()
  .min(1, "タグ名は1文字以上で入力してください")
  .max(30, "タグ名は30文字以内で入力してください");

export const createPostInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "タイトルは必須です")
    .max(100, "タイトルは100文字以内で入力してください"),
  url: httpUrlSchema,
  comment: z.string().trim().max(500, "コメントは500文字以内で入力してください").default(""),
  status: postStatusSchema.default("wip"),
  tags: z.array(tagNameSchema).max(10, "タグは10個以内で指定してください").default([]),
  authorDiscordId: z.string().trim().min(1, "投稿者IDは必須です").max(64),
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

export type PostStatus = z.infer<typeof postStatusSchema>;
export type CreatePostInput = z.infer<typeof createPostInputSchema>;
export type PostResponse = z.infer<typeof postResponseSchema>;
export type PostsListResponse = z.infer<typeof postsListResponseSchema>;

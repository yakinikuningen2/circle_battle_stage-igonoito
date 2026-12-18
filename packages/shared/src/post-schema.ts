import { z } from "zod";
import { promptSchema } from "./activity-schema";

export const POST_STATUSES = ["wip", "published"] as const;

export const postStatusSchema = z.enum(POST_STATUSES);

export const AUTHOR_DISPLAY_NAME_MAX_LENGTH = 50;

const makeHttpUrlSchema = (credentials: "allow" | "reject" | "strip") =>
  z
    .string()
    .trim()
    .transform((value, ctx) => {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.invalid_string,
          validation: "url",
          message: "有効なURLを入力してください",
        });
        return z.NEVER;
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "URLはhttpまたはhttpsスキームのみ許可されています",
        });
        return z.NEVER;
      }

      // Preserve ordinary URLs as written, including case, path, query and fragment.
      if (credentials === "allow" || (!parsed.username && !parsed.password)) return value;

      if (credentials === "reject") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "認証情報を含まない公開用URLを入力してください",
        });
        return z.NEVER;
      }

      // Persisted legacy URLs stay readable without disclosing their credentials.
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    });

export const httpUrlSchema = makeHttpUrlSchema("allow");
export const postUrlInputSchema = makeHttpUrlSchema("reject");
export const postUrlResponseSchema = makeHttpUrlSchema("strip");

export const tagNameSchema = z
  .string()
  .trim()
  .min(1, "タグ名は1文字以上で入力してください")
  .max(30, "タグ名は30文字以内で入力してください");

export const postIdSchema = z.string().uuid("有効な作品IDを指定してください");

// Zod v3 の z.string().datetime() は検証のたびに datetimeRegex() で new RegExp() を生成する。
// 既定オプション（UTC 'Z'、任意精度、閏年・月別日数チェック込み）と完全一致する正規表現を事前コンパイルする。
const ISO_UTC_DATETIME_REGEX =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|02-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?Z$/;

export const isoUtcDatetimeSchema = z.string().regex(ISO_UTC_DATETIME_REGEX, "Invalid datetime");

const postTitleSchema = z
  .string()
  .trim()
  .min(1, "タイトルは必須です")
  .max(100, "タイトルは100文字以内で入力してください");

const postCommentSchema = z.string().trim().max(500, "コメントは500文字以内で入力してください");

const postTagsSchema = z.array(tagNameSchema).max(10, "タグは10個以内で指定してください");

const authorDiscordIdSchema = z.string().trim().min(1, "投稿者IDは必須です").max(64);

export const TEAM_NAME_MAX_LENGTH = 50;
export const TEAM_MEMBER_LIMIT = 10;

const publicTeamText = (label: string) =>
  z
    .string()
    .trim()
    .min(1, label + "を入力してください")
    .max(TEAM_NAME_MAX_LENGTH, label + "は50文字以内で入力してください")
    .refine(
      (name) =>
        !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]|<@!?[0-9]+>|<@&[0-9]+>/u.test(name),
      label + "は改行やDiscordのメンションを含まない表示名で入力してください",
    );

export const postTeamSchema = z
  .object({
    name: publicTeamText("チーム名"),
    members: z
      .array(publicTeamText("メンバー名"))
      .max(TEAM_MEMBER_LIMIT, "メンバー名は10人分までです")
      .transform((names) => [...new Set(names)]),
  })
  .strict();

export type PostTeam = z.infer<typeof postTeamSchema>;

export const createPostInputSchema = z
  .object({
    challengeId: z.string().uuid().optional(),
    team: postTeamSchema.optional(),
    title: postTitleSchema,
    url: postUrlInputSchema,
    comment: postCommentSchema.default(""),
    status: postStatusSchema.default("wip"),
    tags: postTagsSchema.default([]),
    authorDiscordId: authorDiscordIdSchema,
  })
  .refine((value) => value.challengeId === undefined || value.status === "published", {
    path: ["status"],
    message: "挑戦を完了する作品は公開済み（published）で登録してください",
  });

export const updatePostInputSchema = z
  .object({
    title: postTitleSchema.optional(),
    url: postUrlInputSchema.optional(),
    comment: postCommentSchema.optional(),
    status: postStatusSchema.optional(),
    tags: postTagsSchema.optional(),
    team: postTeamSchema.nullable().optional(),
    authorDiscordId: authorDiscordIdSchema,
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.url !== undefined ||
      value.comment !== undefined ||
      value.status !== undefined ||
      value.tags !== undefined ||
      value.team !== undefined,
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

export const publicPostAuthorSchema = z.object({
  displayName: z.string().min(1).max(AUTHOR_DISPLAY_NAME_MAX_LENGTH),
  githubUrl: httpUrlSchema.nullable(),
  xUrl: httpUrlSchema.nullable(),
});

export const postResponseSchema = z.object({
  completedExistingPost: z.literal(true).optional(),
  prompt: promptSchema.optional(),
  id: z.string().uuid(),
  title: z.string(),
  url: postUrlResponseSchema,
  comment: z.string(),
  status: postStatusSchema,
  tags: z.array(tagNameSchema),
  ogpImageUrl: postUrlResponseSchema.nullable(),
  author: publicPostAuthorSchema.nullable().optional(),
  team: postTeamSchema.optional(),
  createdAt: isoUtcDatetimeSchema,
  updatedAt: isoUtcDatetimeSchema,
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
export type PublicPostAuthor = z.infer<typeof publicPostAuthorSchema>;
export type CreatePostInput = z.infer<typeof createPostInputSchema>;
export type UpdatePostInput = z.infer<typeof updatePostInputSchema>;
export type DeletePostInput = z.infer<typeof deletePostInputSchema>;
export type AuthorPostsQueryInput = z.infer<typeof authorPostsQueryInputSchema>;
export type PostResponse = z.infer<typeof postResponseSchema>;
export type OwnedPostResponse = z.infer<typeof ownedPostResponseSchema>;
export type PostsListResponse = z.infer<typeof postsListResponseSchema>;
export type AuthorPostsListResponse = z.infer<typeof authorPostsListResponseSchema>;

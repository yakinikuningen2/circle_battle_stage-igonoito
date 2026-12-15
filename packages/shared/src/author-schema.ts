import { z } from "zod";
import { AUTHOR_DISPLAY_NAME_MAX_LENGTH, httpUrlSchema } from "./post-schema";

export { AUTHOR_DISPLAY_NAME_MAX_LENGTH };
export const GITHUB_USERNAME_MAX_LENGTH = 39;
export const X_USERNAME_MAX_LENGTH = 30;

// GitHub ユーザー名: 1〜39文字、半角英数字と単一ハイフン（先頭・末尾のハイフンおよび連続ハイフン不可）
const GITHUB_USERNAME_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;

// X（旧Twitter）ユーザー名: 1〜30文字、半角英数字とアンダースコア
const X_USERNAME_REGEX = /^[a-zA-Z0-9_]{1,30}$/;

export const authorIdSchema = z.string().uuid("有効な作者IDを指定してください");

export const authorDiscordUserIdSchema = z
  .string()
  .trim()
  .min(1, "DiscordユーザーIDは必須です")
  .max(64);

export const authorDisplayNameSchema = z
  .string()
  .trim()
  .min(1, "表示名は必須です")
  .max(
    AUTHOR_DISPLAY_NAME_MAX_LENGTH,
    `表示名は${AUTHOR_DISPLAY_NAME_MAX_LENGTH}文字以内で入力してください`,
  );

export const githubUsernameSchema = z
  .string()
  .trim()
  .regex(
    GITHUB_USERNAME_REGEX,
    "GitHubユーザー名は1〜39文字の半角英数字・ハイフン（先頭/末尾・連続ハイフン不可）で入力してください",
  );

export const xUsernameSchema = z
  .string()
  .trim()
  .regex(
    X_USERNAME_REGEX,
    `Xユーザー名は1〜${X_USERNAME_MAX_LENGTH}文字の半角英数字・アンダースコア（@なし）で入力してください`,
  );

export const authorProfileQueryInputSchema = z.object({
  discordUserId: authorDiscordUserIdSchema,
});

export const upsertAuthorProfileInputSchema = z.object({
  discordUserId: authorDiscordUserIdSchema,
  displayName: authorDisplayNameSchema,
  githubUsername: githubUsernameSchema.nullable().default(null),
  xUsername: xUsernameSchema.nullable().default(null),
});

export const authorProfileResponseSchema = z.object({
  id: authorIdSchema,
  displayName: z.string().min(1).max(AUTHOR_DISPLAY_NAME_MAX_LENGTH),
  githubUsername: githubUsernameSchema.nullable(),
  githubUrl: httpUrlSchema.nullable(),
  xUsername: xUsernameSchema.nullable(),
  xUrl: httpUrlSchema.nullable(),
  postCount: z.number().int().min(0),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const authorProfileLookupResponseSchema = z.discriminatedUnion("registered", [
  z.object({
    registered: z.literal(true),
    profile: authorProfileResponseSchema,
  }),
  z.object({
    registered: z.literal(false),
    profile: z.null(),
    postCount: z.number().int().min(0),
  }),
]);

export const buildGitHubProfileUrl = (username: string | null): string | null => {
  if (!username) return null;
  const parsed = githubUsernameSchema.safeParse(username);
  if (!parsed.success) return null;
  return `https://github.com/${encodeURIComponent(parsed.data)}`;
};

export const buildXProfileUrl = (username: string | null): string | null => {
  if (!username) return null;
  const parsed = xUsernameSchema.safeParse(username);
  if (!parsed.success) return null;
  return `https://x.com/${encodeURIComponent(parsed.data)}`;
};

export type AuthorProfileQueryInput = z.infer<typeof authorProfileQueryInputSchema>;
export type UpsertAuthorProfileInput = z.infer<typeof upsertAuthorProfileInputSchema>;
export type AuthorProfileResponse = z.infer<typeof authorProfileResponseSchema>;
export type AuthorProfileLookupResponse = z.infer<typeof authorProfileLookupResponseSchema>;

import { describe, expect, it } from "vitest";
import {
  authorPostsQueryInputSchema,
  createPostInputSchema,
  deletePostInputSchema,
  httpUrlSchema,
  postIdSchema,
  postResponseSchema,
  postsListResponseSchema,
  updatePostInputSchema,
} from "./post-schema";

describe("httpUrlSchema", () => {
  it("http と https の URL を許可する", () => {
    expect(httpUrlSchema.parse("https://example.com/app")).toBe("https://example.com/app");
    expect(httpUrlSchema.parse("  http://localhost:3000  ")).toBe("http://localhost:3000");
  });

  it("http/https 以外のスキームや不正な文字列を拒否する", () => {
    expect(() => httpUrlSchema.parse("javascript:alert(1)")).toThrow();
    expect(() => httpUrlSchema.parse("data:text/html,<script>")).toThrow();
    expect(() => httpUrlSchema.parse("file:///etc/passwd")).toThrow();
    expect(() => httpUrlSchema.parse("ftp://example.com/file")).toThrow();
    expect(() => httpUrlSchema.parse("not-a-url")).toThrow();
  });
});

describe("createPostInputSchema", () => {
  it("有効な入力をパースしデフォルト値を補完する", () => {
    const parsed = createPostInputSchema.parse({
      title: "  LoGeek Gallery  ",
      url: "https://github.com/logeek/gallery",
      authorDiscordId: "123456789012345678",
    });

    expect(parsed).toEqual({
      title: "LoGeek Gallery",
      url: "https://github.com/logeek/gallery",
      comment: "",
      status: "wip",
      tags: [],
      authorDiscordId: "123456789012345678",
    });
  });

  it("published ステータスやタグ・コメント付き入力を許可する", () => {
    const parsed = createPostInputSchema.parse({
      title: "作品タイトル",
      url: "https://example.com",
      comment: "LTで発表したツールです",
      status: "published",
      tags: ["TypeScript", "Hono"],
      authorDiscordId: "999",
    });

    expect(parsed.status).toBe("published");
    expect(parsed.tags).toEqual(["TypeScript", "Hono"]);
  });

  it("必須項目欠落や上限超過・不正ステータスを拒否する", () => {
    expect(() =>
      createPostInputSchema.parse({
        title: "   ",
        url: "https://example.com",
        authorDiscordId: "123",
      }),
    ).toThrow();

    expect(() =>
      createPostInputSchema.parse({
        title: "Test",
        url: "https://example.com",
        status: "archived",
        authorDiscordId: "123",
      }),
    ).toThrow();

    expect(() =>
      createPostInputSchema.parse({
        title: "Test",
        url: "https://example.com",
        tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`),
        authorDiscordId: "123",
      }),
    ).toThrow();

    expect(() =>
      createPostInputSchema.parse({
        title: "Test",
        url: "https://example.com",
        authorDiscordId: "",
      }),
    ).toThrow();
  });
});

describe("postResponseSchema / postsListResponseSchema", () => {
  const validPost = {
    id: "550e8400-e29b-41d4-a716-446655440000",
    title: "作品A",
    url: "https://example.com/a",
    comment: "制作中です",
    status: "wip" as const,
    tags: ["React", "Next.js"],
    ogpImageUrl: null,
    createdAt: "2026-12-06T12:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
  };

  it("公開用レスポンスをパースでき、未知の内部フィールドは除外される", () => {
    const parsed = postResponseSchema.parse({
      ...validPost,
      authorDiscordId: "secret-discord-id",
    });

    expect(parsed).toEqual(validPost);
    expect("authorDiscordId" in parsed).toBe(false);
  });

  it("一覧レスポンスをパースできる", () => {
    const parsed = postsListResponseSchema.parse({ posts: [validPost] });
    expect(parsed.posts).toHaveLength(1);
    expect(parsed.posts[0]?.title).toBe("作品A");
  });
});

describe("postIdSchema / updatePostInputSchema / deletePostInputSchema", () => {
  it("postIdSchema は UUID のみ許可する", () => {
    expect(postIdSchema.parse("550e8400-e29b-41d4-a716-446655440000")).toBe(
      "550e8400-e29b-41d4-a716-446655440000",
    );
    expect(() => postIdSchema.parse("not-a-uuid")).toThrow();
  });

  it("updatePostInputSchema は部分更新を受け付け、更新項目が0件の場合は拒否する", () => {
    const parsed = updatePostInputSchema.parse({
      url: "https://example.com/updated",
      status: "published",
      authorDiscordId: " 123456789 ",
    });

    expect(parsed).toEqual({
      url: "https://example.com/updated",
      status: "published",
      authorDiscordId: "123456789",
    });

    expect(() =>
      updatePostInputSchema.parse({
        authorDiscordId: "123456789",
      }),
    ).toThrow("更新する項目を1つ以上指定してください");

    expect(() =>
      updatePostInputSchema.parse({
        url: "javascript:alert(1)",
        authorDiscordId: "123456789",
      }),
    ).toThrow();
  });

  it("deletePostInputSchema は authorDiscordId を必須とする", () => {
    expect(deletePostInputSchema.parse({ authorDiscordId: " 123456789 " })).toEqual({
      authorDiscordId: "123456789",
    });
    expect(() => deletePostInputSchema.parse({ authorDiscordId: "   " })).toThrow();
  });

  it("authorPostsQueryInputSchema は authorDiscordId をトリムして検証する", () => {
    expect(authorPostsQueryInputSchema.parse({ authorDiscordId: " 123456789 " })).toEqual({
      authorDiscordId: "123456789",
    });
    expect(() => authorPostsQueryInputSchema.parse({ authorDiscordId: "   " })).toThrow();
  });
});

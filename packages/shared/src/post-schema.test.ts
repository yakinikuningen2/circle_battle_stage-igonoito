import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  authorPostsQueryInputSchema,
  createPostInputSchema,
  deletePostInputSchema,
  httpUrlSchema,
  isoUtcDatetimeSchema,
  postIdSchema,
  postResponseSchema,
  postsListResponseSchema,
  updatePostInputSchema,
} from "./post-schema";

describe("httpUrlSchema", () => {
  it("http と https の URL を許可し、トリム後の元文字列を保持する", () => {
    expect(httpUrlSchema.parse("https://example.com/app")).toBe("https://example.com/app");
    expect(httpUrlSchema.parse("  http://localhost:3000  ")).toBe("http://localhost:3000");
    expect(httpUrlSchema.parse("HTTPS://EXAMPLE.COM/Path?a=1&b=2#hash")).toBe(
      "HTTPS://EXAMPLE.COM/Path?a=1&b=2#hash",
    );
    expect(httpUrlSchema.parse("http://127.0.0.1:8080/test")).toBe("http://127.0.0.1:8080/test");
    expect(httpUrlSchema.parse("http://[::1]:8080/test")).toBe("http://[::1]:8080/test");
    expect(httpUrlSchema.parse("https://example.com/日本語?q=テスト")).toBe(
      "https://example.com/日本語?q=テスト",
    );
    expect(httpUrlSchema.parse("https://xn--eckwd4c7cu47r2wf.jp/")).toBe(
      "https://xn--eckwd4c7cu47r2wf.jp/",
    );
  });

  it("http/https 以外のスキームや不正な文字列を既存のエラー契約どおりに拒否する", () => {
    const disallowedSchemes = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "mailto:test@example.com",
      "ws://example.com/ws",
      "wss://example.com/ws",
      "blob:https://example.com/1",
    ];
    for (const input of disallowedSchemes) {
      const result = httpUrlSchema.safeParse(input);
      expect(result.success, `should reject scheme: ${input}`).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]?.code).toBe(z.ZodIssueCode.custom);
        expect(result.error.issues[0]?.message).toBe(
          "URLはhttpまたはhttpsスキームのみ許可されています",
        );
      }
    }

    const malformedUrls = [
      "",
      "   ",
      "not-a-url",
      "http://",
      "https://",
      "://example.com",
      "example.com/path",
    ];
    for (const input of malformedUrls) {
      const result = httpUrlSchema.safeParse(input);
      expect(result.success, `should reject malformed: ${input}`).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toHaveLength(1);
        expect(result.error.issues[0]?.code).toBe(z.ZodIssueCode.invalid_string);
        expect(result.error.issues[0]?.message).toBe("有効なURLを入力してください");
      }
    }

    expect(httpUrlSchema.safeParse(123).success).toBe(false);
    expect(httpUrlSchema.safeParse(null).success).toBe(false);
  });

  it("旧実装（.url().refine()）と正常・異常 URL の受理・拒否結果が一致する", () => {
    const legacyHttpUrlSchema = z
      .string()
      .trim()
      .url("有効なURLを入力してください")
      .refine(
        (value) => {
          try {
            const parsed = new URL(value);
            return parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            return false;
          }
        },
        { message: "URLはhttpまたはhttpsスキームのみ許可されています" },
      );

    const cases = [
      "https://example.com/app",
      "  http://localhost:3000  ",
      "HTTPS://EXAMPLE.COM/Path?a=1#frag",
      "http://[::1]:8080/",
      "https://example.com/日本語",
      "",
      "   ",
      "not-a-url",
      "http://",
      "javascript:alert(1)",
      "data:text/html,<script>",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "mailto:user@example.com",
      "ws://example.com/api/events",
    ];

    for (const input of cases) {
      const legacyResult = legacyHttpUrlSchema.safeParse(input);
      const currentResult = httpUrlSchema.safeParse(input);
      expect(currentResult.success, `parity mismatch for: ${input}`).toBe(legacyResult.success);
      if (legacyResult.success && currentResult.success) {
        expect(currentResult.data).toBe(legacyResult.data);
      }
    }
  });

  it("1 回の検証につき new URL() を 1 回だけ実行する", () => {
    const OriginalURL = globalThis.URL;
    let urlInvocations = 0;
    const CountingURL = function (this: unknown, ...args: ConstructorParameters<typeof URL>) {
      urlInvocations += 1;
      return new OriginalURL(...args);
    } as unknown as typeof URL;
    Object.setPrototypeOf(CountingURL, OriginalURL);
    CountingURL.prototype = OriginalURL.prototype;

    globalThis.URL = CountingURL;
    try {
      urlInvocations = 0;
      expect(httpUrlSchema.safeParse("https://example.com/app").success).toBe(true);
      expect(urlInvocations).toBe(1);

      urlInvocations = 0;
      expect(httpUrlSchema.safeParse("javascript:alert(1)").success).toBe(false);
      expect(urlInvocations).toBe(1);

      urlInvocations = 0;
      expect(httpUrlSchema.safeParse("not-a-url").success).toBe(false);
      expect(urlInvocations).toBe(1);
    } finally {
      globalThis.URL = OriginalURL;
    }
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

describe("作品URLの認証情報", () => {
  it.each([
    ["fixture-user", ""],
    ["", "fixture-password"],
    ["fixture-user", "fixture-password"],
  ])("新規登録・編集は URL の認証情報を拒否する (%s, %s)", (username, password) => {
    const url = new URL("https://example.test/work");
    url.username = username;
    url.password = password;
    const body = { title: "作品", url: url.href, authorDiscordId: "fixture-author" };
    for (const schema of [createPostInputSchema, updatePostInputSchema]) {
      const result = schema.safeParse(body);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues).toMatchObject([
          { path: ["url"], message: "認証情報を含まない公開用URLを入力してください" },
        ]);
      }
    }
  });

  it("認証情報のない URL の表記やクエリ・フラグメントは維持する", () => {
    const url = "HTTPS://EXAMPLE.TEST/Path?author=foo%40example.test&b=%2f#Part";
    expect(createPostInputSchema.parse({ title: "作品", url, authorDiscordId: "owner" }).url).toBe(
      url,
    );
    expect(updatePostInputSchema.parse({ url, authorDiscordId: "owner" }).url).toBe(url);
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

  it("既存作品と OGP の認証情報だけを除いて公開し、認証情報がない URL はそのまま返す", () => {
    const url = new URL("https://example.test/Work?q=preserved#part");
    url.username = "fixture-user";
    url.password = "fixture-password";
    const image = new URL("https://example.test/image.png?size=128");
    image.username = "fixture-image-user";
    const ordinary = "HTTPS://EXAMPLE.TEST/Path?keep=%2f#Part";
    const payload = postsListResponseSchema.parse({
      posts: [
        { ...validPost, url: url.href, ogpImageUrl: image.href },
        { ...validPost, url: ordinary, ogpImageUrl: ordinary },
      ],
    });
    expect(payload.posts[0]).toMatchObject({
      url: "https://example.test/Work?q=preserved#part",
      ogpImageUrl: "https://example.test/image.png?size=128",
    });
    expect(payload.posts[1]).toMatchObject({ url: ordinary, ogpImageUrl: ordinary });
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

describe("isoUtcDatetimeSchema", () => {
  it("z.string().datetime() 既定オプションと受理・拒否結果が完全に一致する", () => {
    const zodDefaultDatetime = z.string().datetime();
    const cases = [
      "2026-12-06T12:00:00.000Z",
      "2026-12-06T12:00:00Z",
      "2026-12-06T12:00Z",
      "2026-12-06T00:00:00.123456789Z",
      "2026-12-06T23:59:59.999Z",
      "2024-02-29T12:00:00.000Z",
      "2000-02-29T12:00:00.000Z",
      "2400-02-29T00:00:00Z",
      "2025-02-29T12:00:00.000Z",
      "2100-02-29T12:00:00.000Z",
      "1900-02-29T12:00:00.000Z",
      "2026-04-31T12:00:00.000Z",
      "2026-06-31T12:00:00.000Z",
      "2026-00-10T12:00:00.000Z",
      "2026-13-10T12:00:00.000Z",
      "2026-01-00T12:00:00.000Z",
      "2026-01-32T12:00:00.000Z",
      "2026-01-01T24:00:00.000Z",
      "2026-01-01T12:60:00.000Z",
      "2026-01-01T12:00:60.000Z",
      "2026-12-06T12:00:00+09:00",
      "2026-12-06T12:00:00",
      "2026-12-06 12:00:00Z",
      "2026-12-06T12:00:00.Z",
      "",
      "not-a-date",
    ];

    for (const input of cases) {
      expect(isoUtcDatetimeSchema.safeParse(input).success, `parity mismatch for: ${input}`).toBe(
        zodDefaultDatetime.safeParse(input).success,
      );
    }
  });
});

describe("createPostInputSchema challengeId と status の整合", () => {
  const base = {
    title: "挑戦作品",
    url: "https://example.com/challenge-work",
    authorDiscordId: "123456789",
    challengeId: "550e8400-e29b-41d4-a716-446655440000",
  };

  it("challengeId 指定時は published のみ許可し、wip や未指定を拒否する", () => {
    expect(createPostInputSchema.parse({ ...base, status: "published" }).status).toBe("published");
    expect(() => createPostInputSchema.parse({ ...base, status: "wip" })).toThrow();
    expect(() => createPostInputSchema.parse(base)).toThrow();
  });

  it("通常登録（challengeId なし）では従来どおり wip が既定値となる", () => {
    const parsed = createPostInputSchema.parse({
      title: "通常作品",
      url: "https://example.com/normal",
      authorDiscordId: "123456789",
    });
    expect(parsed.status).toBe("wip");
  });
});

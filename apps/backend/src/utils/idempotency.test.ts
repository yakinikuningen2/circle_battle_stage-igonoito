import { createPostInputSchema } from "@logeek/shared";
import { describe, expect, it } from "vitest";
import { AppError } from "../errors/app-error";
import {
  computeCreatePostRequestHash,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  normalizeCreatePostInputForHash,
  parseIdempotencyKeyHeader,
  validateIdempotencyKey,
} from "./idempotency";

describe("idempotency key validation", () => {
  it("ヘッダー未指定時は undefined を返す（既存キーなし経路の後方互換）", () => {
    expect(parseIdempotencyKeyHeader(undefined)).toBeUndefined();
  });

  it("有効なキー（Snowflake・UUID・接頭辞付き・1文字・128文字境界）を受け入れる", () => {
    expect(parseIdempotencyKeyHeader("1324567890123456789")).toBe("1324567890123456789");
    expect(parseIdempotencyKeyHeader("11111111-1111-4111-8111-111111111111")).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(parseIdempotencyKeyHeader("discord:1324567890123456789")).toBe(
      "discord:1324567890123456789",
    );
    expect(validateIdempotencyKey("a")).toBe("a");
    const maxKey = "k".repeat(IDEMPOTENCY_KEY_MAX_LENGTH);
    expect(validateIdempotencyKey(maxKey)).toBe(maxKey);
  });

  it.each([
    ["空文字", ""],
    ["空白のみ", "   "],
    ["前後空白あり", " 12345 "],
    ["内部空白あり", "key 123"],
    ["タブ文字あり", "key\t123"],
    ["改行あり", "key\n123"],
    ["CRLF あり", "key\r\n123"],
    ["NULL バイトあり", "key\u0000123"],
    ["DEL 制御文字あり", "key\x7f123"],
    ["非 ASCII（日本語）", "冪等キー"],
    ["非 ASCII（絵文字）", "key-🔑"],
    ["129 文字（上限超過）", "k".repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1)],
  ])("不正なキー（%s）を 400 BAD_REQUEST で拒否する", (_label, invalidKey) => {
    let caught: unknown;
    try {
      validateIdempotencyKey(invalidKey);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AppError);
    const appError = caught as AppError;
    expect(appError.statusCode).toBe(400);
    expect(appError.code).toBe("BAD_REQUEST");
    expect(appError.details?.[IDEMPOTENCY_KEY_HEADER]).toBeDefined();
  });
});

describe("computeCreatePostRequestHash", () => {
  const baseRaw = {
    title: "LoGeek Gallery",
    url: "https://example.com/logeek",
    comment: "ハッカソン作品",
    status: "wip" as const,
    tags: ["TypeScript", "Hono"],
    authorDiscordId: "123456789012345678",
  };

  it("SHA-256 小文字 64 桁 hex を生成し、正規化オブジェクトの項目順を固定する", () => {
    const parsed = createPostInputSchema.parse(baseRaw);
    const normalized = normalizeCreatePostInputForHash(parsed);
    expect(Object.keys(normalized)).toEqual([
      "title",
      "url",
      "comment",
      "status",
      "tags",
      "authorDiscordId",
    ]);

    const hash = computeCreatePostRequestHash(parsed);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("デフォルト値省略・前後空白トリム・重複タグ・入力オブジェクトのキー順差は同一ハッシュになる", () => {
    const minimalParsed = createPostInputSchema.parse({
      authorDiscordId: " 123456789012345678 ",
      url: "  https://example.com/logeek  ",
      title: "  LoGeek Gallery  ",
    });
    const explicitDefaultsParsed = createPostInputSchema.parse({
      title: "LoGeek Gallery",
      url: "https://example.com/logeek",
      comment: "   ",
      status: "wip",
      tags: [],
      authorDiscordId: "123456789012345678",
    });

    expect(computeCreatePostRequestHash(minimalParsed)).toBe(
      computeCreatePostRequestHash(explicitDefaultsParsed),
    );

    const dupTagsParsed = createPostInputSchema.parse({
      ...baseRaw,
      tags: ["TypeScript", "Hono", "TypeScript", " Hono ", "typescript"],
    });
    const uniqueTagsParsed = createPostInputSchema.parse({
      ...baseRaw,
      tags: ["TypeScript", "Hono"],
    });
    expect(computeCreatePostRequestHash(dupTagsParsed)).toBe(
      computeCreatePostRequestHash(uniqueTagsParsed),
    );
  });

  it("チーム追加・変更を別リクエストとし、表示名の正規化は同じハッシュにする", () => {
    const hash = (team?: unknown) =>
      computeCreatePostRequestHash(createPostInputSchema.parse({ ...baseRaw, team }));
    const team = { name: "Team", members: ["foo"] };
    expect(hash(team)).toBe(hash({ members: [" foo ", "foo"], name: " Team " }));
    expect(hash()).not.toBe(hash(team));
    expect(hash(team)).not.toBe(hash({ ...team, members: ["bar"] }));
  });

  it("タグ順序・authorDiscordId・各入力項目のいずれかが異なれば別ハッシュになる", () => {
    const baseHash = computeCreatePostRequestHash(createPostInputSchema.parse(baseRaw));

    const variants = [
      { ...baseRaw, title: "LoGeek Gallery v2" },
      { ...baseRaw, url: "https://example.com/logeek-2" },
      { ...baseRaw, comment: "別のコメント" },
      { ...baseRaw, status: "published" as const },
      // タグ順序違いは別リクエストとして扱う（既存 createPost の返却順序仕様と整合）
      { ...baseRaw, tags: ["Hono", "TypeScript"] },
      // authorDiscordId も必ずハッシュ対象に含める
      { ...baseRaw, authorDiscordId: "999999999999999999" },
    ];

    for (const variant of variants) {
      const variantHash = computeCreatePostRequestHash(createPostInputSchema.parse(variant));
      expect(variantHash).not.toBe(baseHash);
    }
  });
});

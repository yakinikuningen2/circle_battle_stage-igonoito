import { apiErrorResponseSchema, postResponseSchema, type CreatePostInput } from "@logeek/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { Database } from "../db/client";
import { postTags, posts, tags } from "../db/schema";
import { handleError, handleNotFound } from "../middleware/error-handler";
import { createPost } from "../services/post-write-service";
import { createPostsWriteRoutes, type PostsWriteRouteDeps } from "./posts-write";

const TEST_SECRET = "super-secret-internal-token-value";
const SAMPLE_POST_ID = "11111111-1111-4111-8111-111111111111";
const SAMPLE_TAG_TS_ID = "22222222-2222-4222-8222-222222222222";
const SAMPLE_TAG_HONO_ID = "33333333-3333-4333-8333-333333333333";

const createTestApp = (deps: PostsWriteRouteDeps = {}): Hono => {
  const testApp = new Hono();
  testApp.onError(handleError);
  testApp.notFound(handleNotFound);
  testApp.route("/api/posts", createPostsWriteRoutes(deps));
  return testApp;
};

interface FakeDbOptions {
  existingTags?: Array<{ id: string; name: string }>;
  failOnPostTagsInsert?: boolean;
}

const createFakeDb = (options: FakeDbOptions = {}) => {
  const insertedPosts: Array<Record<string, unknown>> = [];
  const insertedTagBatches: Array<Array<{ name: string }>> = [];
  const insertedPostTagBatches: Array<Array<{ postId: string; tagId: string }>> = [];
  const tagStore = new Map<string, string>(
    (options.existingTags ?? []).map((tag) => [tag.name, tag.id]),
  );
  const generatedTagIds = [SAMPLE_TAG_TS_ID, SAMPLE_TAG_HONO_ID].filter(
    (id) => !Array.from(tagStore.values()).includes(id),
  );
  let tagSeq = 0;
  let transactionCalled = false;

  const createdAt = new Date("2026-04-01T12:00:00.000Z");
  const updatedAt = new Date("2026-04-01T12:00:00.000Z");

  const tx = {
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        if (table === posts) {
          const row = values as Record<string, unknown>;
          insertedPosts.push(row);
          return {
            returning: async () => [
              {
                id: SAMPLE_POST_ID,
                title: row.title as string,
                url: row.url as string,
                comment: row.comment as string,
                status: row.status as "wip" | "published",
                ogpImageUrl: null,
                authorDiscordId: row.authorDiscordId as string,
                createdAt,
                updatedAt,
              },
            ],
          };
        }

        if (table === tags) {
          const rows = values as Array<{ name: string }>;
          insertedTagBatches.push(rows);
          return {
            onConflictDoNothing: async () => {
              for (const row of rows) {
                if (!tagStore.has(row.name)) {
                  const nextId =
                    generatedTagIds[tagSeq] ??
                    `44444444-4444-4444-8444-${String(tagSeq + 1).padStart(12, "0")}`;
                  tagSeq += 1;
                  tagStore.set(row.name, nextId);
                }
              }
            },
          };
        }

        if (table === postTags) {
          const rows = values as Array<{ postId: string; tagId: string }>;
          insertedPostTagBatches.push(rows);
          return {
            onConflictDoNothing: async () => {
              if (options.failOnPostTagsInsert) {
                throw new Error("db connection lost during post_tags insert");
              }
            },
          };
        }

        throw new Error("Unexpected table");
      },
    }),
    select: () => ({
      from: (table: unknown) => {
        if (table !== tags) {
          throw new Error("Unexpected select table");
        }
        return {
          where: async () =>
            Array.from(tagStore.entries()).map(([name, id]) => ({
              id,
              name,
            })),
        };
      },
    }),
  };

  const db = {
    transaction: async <T>(callback: (trx: typeof tx) => Promise<T>): Promise<T> => {
      transactionCalled = true;
      return callback(tx);
    },
  } as unknown as Database;

  return {
    db,
    get transactionCalled() {
      return transactionCalled;
    },
    insertedPosts,
    insertedTagBatches,
    insertedPostTagBatches,
  };
};

describe("POST /api/posts", () => {
  const originalSecret = process.env.INTERNAL_API_SECRET;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET;
    } else {
      process.env.INTERNAL_API_SECRET = originalSecret;
    }
  });

  describe("正常系", () => {
    it("X-Internal-Secret 認証と有効なリクエストで 201 と登録結果を返す", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const fake = createFakeDb();
      const testApp = createTestApp({
        createPost: (input) => createPost(input, fake.db),
      });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({
          title: "  LoGeek Gallery  ",
          url: "https://example.com/logeek",
          comment: "  ハッカソン作品です  ",
          status: "published",
          tags: ["TypeScript", "Hono", "TypeScript"],
          authorDiscordId: "123456789012345678",
        }),
      });

      expect(res.status).toBe(201);
      const body = postResponseSchema.parse(await res.json());
      expect(body).toEqual({
        id: SAMPLE_POST_ID,
        title: "LoGeek Gallery",
        url: "https://example.com/logeek",
        comment: "ハッカソン作品です",
        status: "published",
        tags: ["TypeScript", "Hono"],
        ogpImageUrl: null,
        createdAt: "2026-04-01T12:00:00.000Z",
        updatedAt: "2026-04-01T12:00:00.000Z",
      });
      expect(fake.transactionCalled).toBe(true);
      expect(fake.insertedPosts).toHaveLength(1);
      expect(fake.insertedTagBatches).toEqual([[{ name: "TypeScript" }, { name: "Hono" }]]);
      expect(fake.insertedPostTagBatches).toEqual([
        [
          { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID },
          { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_HONO_ID },
        ],
      ]);
    });

    it("Authorization: Bearer ヘッダーと省略可能フィールド未指定でもデフォルト値で 201 を返す", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const fake = createFakeDb();
      const testApp = createTestApp({
        createPost: (input) => createPost(input, fake.db),
      });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${TEST_SECRET}`,
        },
        body: JSON.stringify({
          title: "最小構成の投稿",
          url: "http://example.com/demo",
          authorDiscordId: "987654321098765432",
        }),
      });

      expect(res.status).toBe(201);
      const body = postResponseSchema.parse(await res.json());
      expect(body.comment).toBe("");
      expect(body.status).toBe("wip");
      expect(body.tags).toEqual([]);
      expect(fake.insertedTagBatches).toEqual([]);
      expect(fake.insertedPostTagBatches).toEqual([]);
    });

    it("createApp() に POST /api/posts がマウントされている", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const mountedApp = createApp();

      const res = await mountedApp.request("/api/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(401);
      const body = apiErrorResponseSchema.parse(await res.json());
      expect(body.error.code).toBe("UNAUTHORIZED");
    });
  });

  describe("異常系（内部認証）", () => {
    it("内部トークンが欠落している場合は 401 UNAUTHORIZED を返す", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const createPostSpy = vi.fn();
      const testApp = createTestApp({ createPost: createPostSpy });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Test",
          url: "https://example.com",
          authorDiscordId: "123",
        }),
      });

      expect(res.status).toBe(401);
      const body = apiErrorResponseSchema.parse(await res.json());
      expect(body.error.code).toBe("UNAUTHORIZED");
      expect(createPostSpy).not.toHaveBeenCalled();
    });

    it("Authorization のスキームが Bearer 以外の場合は 401 UNAUTHORIZED を返す", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const testApp = createTestApp({ createPost: vi.fn() });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${TEST_SECRET}`,
        },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(401);
      const body = apiErrorResponseSchema.parse(await res.json());
      expect(body.error.code).toBe("UNAUTHORIZED");
    });

    it("内部トークンが不一致の場合は 403 FORBIDDEN を返し、トークンをログや応答に出力しない", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const createPostSpy = vi.fn();
      const testApp = createTestApp({ createPost: createPostSpy });
      const wrongSecret = "wrong-secret-token-value";

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": wrongSecret,
          Authorization: `Bearer ${TEST_SECRET}`,
        },
        body: JSON.stringify({
          title: "Test",
          url: "https://example.com",
          authorDiscordId: "123",
        }),
      });

      expect(res.status).toBe(403);
      const rawText = await res.text();
      expect(rawText).not.toContain(TEST_SECRET);
      expect(rawText).not.toContain(wrongSecret);
      const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
      expect(body.error.code).toBe("FORBIDDEN");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(TEST_SECRET);
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(wrongSecret);
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(TEST_SECRET);
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(wrongSecret);
      expect(createPostSpy).not.toHaveBeenCalled();
    });

    it("INTERNAL_API_SECRET が未設定の場合は 500 INTERNAL_SERVER_ERROR を返す", async () => {
      delete process.env.INTERNAL_API_SECRET;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const testApp = createTestApp({ createPost: vi.fn() });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(500);
      const body = apiErrorResponseSchema.parse(await res.json());
      expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    });
  });

  describe("異常系（入力バリデーション・DBエラー）", () => {
    it("JSON 構文が不正な場合は 400 BAD_REQUEST を返す", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const testApp = createTestApp({ createPost: vi.fn() });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: "{broken-json",
      });

      expect(res.status).toBe(400);
      const body = apiErrorResponseSchema.parse(await res.json());
      expect(body.error.code).toBe("BAD_REQUEST");
    });

    it.each(["javascript:alert(1)", "ftp://example.com/file", "not-a-valid-url"])(
      "不正な URL (%s) の場合は 400 BAD_REQUEST と url の詳細エラーを返す",
      async (invalidUrl) => {
        process.env.INTERNAL_API_SECRET = TEST_SECRET;
        const createPostSpy = vi.fn();
        const testApp = createTestApp({ createPost: createPostSpy });

        const res = await testApp.request("/api/posts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": TEST_SECRET,
          },
          body: JSON.stringify({
            title: "URL 検証テスト",
            url: invalidUrl,
            authorDiscordId: "1234567890",
          }),
        });

        expect(res.status).toBe(400);
        const body = apiErrorResponseSchema.parse(await res.json());
        expect(body.error.code).toBe("BAD_REQUEST");
        expect(body.error.details?.url?.length).toBeGreaterThan(0);
        expect(createPostSpy).not.toHaveBeenCalled();
      },
    );

    it("必須項目の欠落やタグ数超過の場合は 400 BAD_REQUEST とフィールド詳細を返す", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const createPostSpy = vi.fn();
      const testApp = createTestApp({ createPost: createPostSpy });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({
          title: "   ",
          url: "https://example.com/ok",
          tags: Array.from({ length: 11 }, (_, idx) => `tag-${idx}`),
          authorDiscordId: "",
        }),
      });

      expect(res.status).toBe(400);
      const body = apiErrorResponseSchema.parse(await res.json());
      expect(body.error.code).toBe("BAD_REQUEST");
      expect(body.error.details?.title).toBeDefined();
      expect(body.error.details?.tags).toBeDefined();
      expect(body.error.details?.authorDiscordId).toBeDefined();
      expect(createPostSpy).not.toHaveBeenCalled();
    });

    it("トランザクション保存中に DB エラーが発生した場合は 500 を返し内部情報を露出しない", async () => {
      process.env.INTERNAL_API_SECRET = TEST_SECRET;
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const fake = createFakeDb({ failOnPostTagsInsert: true });
      const testApp = createTestApp({
        createPost: (input) => createPost(input, fake.db),
      });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({
          title: "DB エラーテスト",
          url: "https://example.com/db-error",
          tags: ["TypeScript"],
          authorDiscordId: "1234567890",
        }),
      });

      expect(res.status).toBe(500);
      const rawText = await res.text();
      expect(rawText).not.toContain("db connection lost");
      const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
      expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("db connection lost");
    });
  });

  describe("post-write-service 単体動作", () => {
    it("既存タグを再利用しつつ新規タグのみ追加し、post_tags に関連付ける", async () => {
      const fake = createFakeDb({
        existingTags: [{ id: SAMPLE_TAG_TS_ID, name: "TypeScript" }],
      });
      const input: CreatePostInput = {
        title: "既存タグ再利用テスト",
        url: "https://example.com/tags",
        comment: "",
        status: "wip",
        tags: ["TypeScript", "Hono"],
        authorDiscordId: "111222333",
      };

      const result = await createPost(input, fake.db);

      expect(result.tags).toEqual(["TypeScript", "Hono"]);
      expect(fake.insertedPostTagBatches).toEqual([
        [
          { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID },
          { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_HONO_ID },
        ],
      ]);
    });
  });
});

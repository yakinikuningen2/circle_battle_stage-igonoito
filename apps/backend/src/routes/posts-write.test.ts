import {
  apiErrorResponseSchema,
  postResponseSchema,
  type CreatePostInput,
  type PostDiffEvent,
} from "@logeek/shared";
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { Database } from "../db/client";
import { authors, gachaPlayers, postIdempotencyKeys, postTags, posts, tags } from "../db/schema";
import { handleError, handleNotFound } from "../middleware/error-handler";
import { createPost, deletePost, updatePost } from "../services/post-write-service";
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

interface FakePostRecord {
  id: string;
  prompt?: { theme: string; format: string; rule: string; level: "easy" | "normal" | "hard" };
  title: string;
  url: string;
  comment: string;
  status: "wip" | "published";
  ogpImageUrl: string | null;
  authorDiscordId: string;
  tagVersion?: number;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeDbOptions {
  existingPosts?: FakePostRecord[];
  existingTags?: Array<{ id: string; name: string }>;
  existingPostTags?: Array<{ postId: string; tagId: string; source?: "manual" | "auto" }>;
  existingAuthors?: Array<{ discordUserId: string; githubUsername: string | null }>;
  failOnTagsInsert?: boolean;
  failOnPostTagsInsert?: boolean;
  dropTagNamesOnLink?: readonly string[];
}

const pgDialect = new PgDialect();

const createFakeDb = (options: FakeDbOptions = {}) => {
  const insertedPosts: Array<Record<string, unknown>> = [];
  const insertedTagBatches: Array<Array<{ name: string }>> = [];
  const insertedPostTagBatches: Array<
    Array<{ postId: string; tagId: string; source?: "manual" | "auto" }>
  > = [];
  const executedStatements: Array<{ sql: string; params: unknown[] }> = [];
  const selectedPostLockColumns: Array<string[] | null> = [];
  let tagsSelectCount = 0;
  const postStore = new Map<string, FakePostRecord>(
    (options.existingPosts ?? []).map((post) => [post.id, { ...post }]),
  );
  const tagStore = new Map<string, string>(
    (options.existingTags ?? []).map((tag) => [tag.name, tag.id]),
  );
  const authorStore = new Map<string, string | null>(
    (options.existingAuthors ?? []).map((author) => [author.discordUserId, author.githubUsername]),
  );
  let postTagStore: Array<{ postId: string; tagId: string; source?: "manual" | "auto" }> = (
    options.existingPostTags ?? []
  ).map((row) => ({ ...row }));
  const generatedTagIds = [SAMPLE_TAG_TS_ID, SAMPLE_TAG_HONO_ID].filter(
    (id) => !Array.from(tagStore.values()).includes(id),
  );
  let tagSeq = 0;
  let transactionCalled = false;
  let forUpdateCalled = false;
  const idempotencyStore = new Map<
    string,
    {
      key: string;
      requestHash: string;
      postId: string | null;
      responsePayload: unknown;
    }
  >();

  const createdAt = new Date("2026-04-01T12:00:00.000Z");
  const updatedAt = new Date("2026-04-01T12:00:00.000Z");

  const extractStringParams = (condition: unknown): string[] => {
    const params: string[] = [];
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") {
        return;
      }
      if (
        "queryChunks" in node &&
        Array.isArray((node as { queryChunks: unknown[] }).queryChunks)
      ) {
        for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
          visit(chunk);
        }
        return;
      }
      if ("value" in node) {
        const val = (node as { value: unknown }).value;
        if (typeof val === "string") {
          params.push(val);
        }
      }
    };
    visit(condition);
    return params;
  };

  const tx = {
    execute: async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      const compiled = pgDialect.sqlToQuery(query);
      executedStatements.push({ sql: compiled.sql, params: compiled.params });

      if (compiled.sql.startsWith("select pg_advisory_xact_lock(")) {
        return { rows: [], rowCount: 1 };
      }

      if (compiled.sql.startsWith('insert into "tags"')) {
        const tagNames = compiled.params[0] as string[];
        insertedTagBatches.push(tagNames.map((name) => ({ name })));
        if (options.failOnTagsInsert) {
          throw new Error("db connection lost during tags insert");
        }
        let insertedCount = 0;
        for (const name of tagNames) {
          if (!tagStore.has(name)) {
            const nextId =
              generatedTagIds[tagSeq] ??
              `44444444-4444-4444-8444-${String(tagSeq + 1).padStart(12, "0")}`;
            tagSeq += 1;
            tagStore.set(name, nextId);
            insertedCount += 1;
          }
        }
        return { rows: [], rowCount: insertedCount };
      }

      if (compiled.sql.startsWith('insert into "post_tags"')) {
        if (options.failOnPostTagsInsert) {
          throw new Error("db connection lost during post_tags insert");
        }
        const hasSourceColumn = compiled.sql.includes('"source"');
        const postId = compiled.params[0] as string;
        const source = hasSourceColumn ? (compiled.params[1] as "manual" | "auto") : undefined;
        const tagNames = (hasSourceColumn ? compiled.params[2] : compiled.params[1]) as string[];
        const dropped = new Set(options.dropTagNamesOnLink ?? []);

        const batch: Array<{ postId: string; tagId: string; source?: "manual" | "auto" }> = [];
        let insertedCount = 0;
        for (const name of tagNames) {
          if (dropped.has(name)) {
            continue;
          }
          const tagId = tagStore.get(name);
          if (!tagId) {
            continue;
          }
          const row = source ? { postId, tagId, source } : { postId, tagId };
          batch.push(row);
          if (
            !postTagStore.some(
              (existing) => existing.postId === row.postId && existing.tagId === row.tagId,
            )
          ) {
            postTagStore.push(row);
            insertedCount += 1;
          }
        }
        insertedPostTagBatches.push(batch);
        return { rows: [], rowCount: insertedCount };
      }

      throw new Error(`Unexpected execute SQL: ${compiled.sql}`);
    },
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        if (table === posts) {
          const row = values as Record<string, unknown>;
          insertedPosts.push(row);
          const created: FakePostRecord = {
            id: SAMPLE_POST_ID,
            ...(row.prompt ? { prompt: row.prompt as FakePostRecord["prompt"] } : {}),
            title: row.title as string,
            url: row.url as string,
            comment: row.comment as string,
            status: row.status as "wip" | "published",
            ogpImageUrl: null,
            authorDiscordId: row.authorDiscordId as string,
            tagVersion: 1,
            createdAt,
            updatedAt,
          };
          postStore.set(created.id, created);
          return {
            returning: async () => [created],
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
              for (const row of rows) {
                if (
                  !postTagStore.some(
                    (existing) => existing.postId === row.postId && existing.tagId === row.tagId,
                  )
                ) {
                  postTagStore.push(row);
                }
              }
            },
          };
        }

        if (table === postIdempotencyKeys) {
          const row = values as { key: string; requestHash: string };
          const exists = idempotencyStore.has(row.key);
          if (!exists) {
            idempotencyStore.set(row.key, {
              key: row.key,
              requestHash: row.requestHash,
              postId: null,
              responsePayload: null,
            });
          }
          return {
            onConflictDoNothing: () => ({
              returning: async () => (exists ? [] : [{ key: row.key }]),
            }),
          };
        }

        throw new Error("Unexpected table");
      },
    }),
    update: (table: unknown) => {
      if (table === postIdempotencyKeys) {
        return {
          set: (values: Record<string, unknown>) => ({
            where: (condition: unknown) => ({
              returning: async () => {
                const [targetKey] = extractStringParams(condition);
                const entry = targetKey
                  ? idempotencyStore.get(targetKey)
                  : Array.from(idempotencyStore.values())[0];
                if (!entry) {
                  return [];
                }
                if (values.postId !== undefined) {
                  entry.postId = values.postId as string;
                }
                if (values.responsePayload !== undefined) {
                  entry.responsePayload = values.responsePayload;
                }
                return [{ key: entry.key }];
              },
            }),
          }),
        };
      }
      if (table !== posts) {
        throw new Error("Unexpected update table");
      }
      return {
        set: (values: Partial<FakePostRecord>) => ({
          where: (condition: unknown) => ({
            returning: async () => {
              const [targetId, expectedAuthorId] = extractStringParams(condition);
              if (!targetId) {
                return [];
              }
              const current = postStore.get(targetId);
              if (!current) {
                return [];
              }
              if (expectedAuthorId && current.authorDiscordId !== expectedAuthorId) {
                return [];
              }
              const next: FakePostRecord = {
                ...current,
                ...values,
              };
              postStore.set(targetId, next);
              return [next];
            },
          }),
        }),
      };
    },
    delete: (table: unknown) => ({
      where: (condition: unknown) => {
        const [targetId, expectedAuthorId] = extractStringParams(condition);
        if (table === posts) {
          return {
            returning: async () => {
              if (!targetId) {
                return [];
              }
              const current = postStore.get(targetId);
              if (!current) {
                return [];
              }
              if (expectedAuthorId && current.authorDiscordId !== expectedAuthorId) {
                return [];
              }
              postStore.delete(targetId);
              postTagStore = postTagStore.filter((row) => row.postId !== targetId);
              return [{ id: targetId }];
            },
          };
        }
        if (table === postTags) {
          return (async () => {
            if (targetId) {
              const targetSource = expectedAuthorId;
              postTagStore = postTagStore.filter((row) => {
                if (row.postId !== targetId) {
                  return true;
                }
                if (targetSource !== undefined) {
                  return (row.source ?? "manual") !== targetSource;
                }
                return false;
              });
            }
          })();
        }
        throw new Error("Unexpected delete table");
      },
    }),
    select: (fields?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === tags) {
          tagsSelectCount += 1;
          return {
            where: async () =>
              Array.from(tagStore.entries()).map(([name, id]) => ({
                id,
                name,
              })),
          };
        }
        if (table === postIdempotencyKeys) {
          return {
            where: async (condition: unknown) => {
              const [targetKey] = extractStringParams(condition);
              const entry = targetKey ? idempotencyStore.get(targetKey) : undefined;
              return entry ? [entry] : [];
            },
          };
        }
        if (table === posts) {
          return {
            where: (condition: unknown) => {
              const [targetId] = extractStringParams(condition);
              const resolveRows = async () => {
                if (!targetId) {
                  return [];
                }
                const found = postStore.get(targetId);
                return found ? [found] : [];
              };
              return {
                limit: async (limit: number) => {
                  const [authorId, url, exceptPostId] = extractStringParams(condition);
                  return Array.from(postStore.values())
                    .filter(
                      (row) =>
                        row.authorDiscordId === authorId &&
                        row.url === url &&
                        row.id !== exceptPostId,
                    )
                    .slice(0, limit);
                },
                for: (mode: string) => {
                  if (mode === "update") {
                    forUpdateCalled = true;
                    selectedPostLockColumns.push(fields ? Object.keys(fields) : null);
                  }
                  return resolveRows();
                },
              };
            },
          };
        }
        if (table === postTags) {
          return {
            innerJoin: () => ({
              where: (condition: unknown) => ({
                orderBy: async () => {
                  const [targetId] = extractStringParams(condition);
                  const tagNameById = new Map(
                    Array.from(tagStore.entries()).map(([name, id]) => [id, name]),
                  );
                  return postTagStore
                    .filter((row) => row.postId === targetId)
                    .map((row) => ({
                      name: tagNameById.get(row.tagId) ?? "",
                      source: row.source ?? "manual",
                    }))
                    .filter((row) => row.name.length > 0)
                    .sort((a, b) => a.name.localeCompare(b.name));
                },
              }),
            }),
          };
        }
        if (table === authors) {
          return {
            where: async (condition: unknown) => {
              const [targetDiscordId] = extractStringParams(condition);
              if (!targetDiscordId || !authorStore.has(targetDiscordId)) {
                return [];
              }
              return [{ githubUsername: authorStore.get(targetDiscordId) ?? null }];
            },
          };
        }
        throw new Error("Unexpected select table");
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
    get forUpdateCalled() {
      return forUpdateCalled;
    },
    postStore,
    get postTagStore() {
      return postTagStore;
    },
    insertedPosts,
    insertedTagBatches,
    insertedPostTagBatches,
    executedStatements,
    selectedPostLockColumns,
    get tagsSelectCount() {
      return tagsSelectCount;
    },
  };
};

describe("作品URL の認証情報を内部 API に保存しない", () => {
  it.each([
    ["POST", "/api/posts"],
    ["PATCH", "/api/posts/" + SAMPLE_POST_ID],
  ])("%s は認証情報付き URL を保存前に拒否する", async (method, path) => {
    const createPost = vi.fn();
    const updatePost = vi.fn();
    const notifyPostEvent = vi.fn();
    const app = createTestApp({
      internalApiSecret: TEST_SECRET,
      createPost,
      updatePost,
      notifyPostEvent,
    });
    const url = new URL("https://example.test/work");
    url.username = "fixture-user";
    url.password = "fixture-password";
    const res = await app.request(path, {
      method,
      headers: { "Content-Type": "application/json", "X-Internal-Secret": TEST_SECRET },
      body: JSON.stringify({ title: "作品", url: url.href, authorDiscordId: "fixture-author" }),
    });

    expect(res.status).toBe(400);
    const raw = await res.text();
    expect(apiErrorResponseSchema.parse(JSON.parse(raw)).error.details?.url).toEqual([
      "認証情報を含まない公開用URLを入力してください",
    ]);
    expect(raw).not.toContain("fixture-user");
    expect(raw).not.toContain("fixture-password");
    expect(createPost).not.toHaveBeenCalled();
    expect(updatePost).not.toHaveBeenCalled();
    expect(notifyPostEvent).not.toHaveBeenCalled();
  });
});

describe("POST /api/posts", () => {
  const originalSecret = process.env.INTERNAL_API_SECRET;

  afterEach(() => {
    vi.useRealTimers();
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

describe("PATCH /api/posts/:id", () => {
  const originalSecret = process.env.INTERNAL_API_SECRET;
  const OWNER_ID = "123456789012345678";
  const OTHER_USER_ID = "999999999999999999";

  const createSeededFakeDb = () =>
    createFakeDb({
      existingPosts: [
        {
          id: SAMPLE_POST_ID,
          title: "初期タイトル",
          url: "https://example.com/initial",
          comment: "初期コメント",
          status: "wip",
          ogpImageUrl: null,
          authorDiscordId: OWNER_ID,
          createdAt: new Date("2026-04-01T12:00:00.000Z"),
          updatedAt: new Date("2026-04-01T12:00:00.000Z"),
        },
      ],
      existingTags: [
        { id: SAMPLE_TAG_TS_ID, name: "TypeScript" },
        { id: SAMPLE_TAG_HONO_ID, name: "Hono" },
      ],
      existingPostTags: [
        { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID },
        { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_HONO_ID },
      ],
    });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET;
    } else {
      process.env.INTERNAL_API_SECRET = originalSecret;
    }
  });

  it("所有者が URL・コメント・ステータスを部分更新すると 200 と更新後データ（既存タグ維持）を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      updatePost: (id, input) => updatePost(id, input, fake.db),
    });

    const res = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        url: "https://example.com/updated",
        comment: "公開しました！",
        status: "published",
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(res.status).toBe(200);
    const rawJson: unknown = await res.json();
    expect("authorDiscordId" in (rawJson as Record<string, unknown>)).toBe(false);
    const body = postResponseSchema.parse(rawJson);
    expect(body).toMatchObject({
      id: SAMPLE_POST_ID,
      title: "初期タイトル",
      url: "https://example.com/updated",
      comment: "公開しました！",
      status: "published",
      tags: ["Hono", "TypeScript"],
      ogpImageUrl: null,
      createdAt: "2026-04-01T12:00:00.000Z",
    });
    expect(body.updatedAt).not.toBe("2026-04-01T12:00:00.000Z");
    expect(fake.forUpdateCalled).toBe(true);
  });

  it("URL変更時は同じ作者の既存作品だけと競合し、同一URLのままの編集はできる", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const firstPost = fake.postStore.get(SAMPLE_POST_ID)!;
    const otherPostId = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
    const duplicateUrl = "https://example.com/existing";
    fake.postStore.set(otherPostId, { ...firstPost, id: otherPostId, url: duplicateUrl });
    const app = createTestApp({ updatePost: (id, input) => updatePost(id, input, fake.db) });
    const update = (url: string) =>
      app.request("/api/posts/" + SAMPLE_POST_ID, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Internal-Secret": TEST_SECRET },
        body: JSON.stringify({ url, title: "編集内容", authorDiscordId: OWNER_ID }),
      });

    const conflict = await update(duplicateUrl);
    expect(conflict.status).toBe(409);
    expect(apiErrorResponseSchema.parse(await conflict.json()).error.code).toBe(
      "DUPLICATE_POST_URL",
    );
    expect(fake.postStore.get(SAMPLE_POST_ID)).toEqual(firstPost);
    expect(fake.executedStatements).toContainEqual({
      sql: "select pg_advisory_xact_lock(hashtextextended($1::text, 0))",
      params: [JSON.stringify(["logeek:post-author-url", OWNER_ID, duplicateUrl])],
    });

    // 以前からある同じ作者・同じURLの行も、URLを変えずに編集する分には拒否しない。
    fake.postStore.set(otherPostId, { ...firstPost, id: otherPostId });
    expect((await update(firstPost.url)).status).toBe(200);

    fake.postStore.set(otherPostId, {
      ...firstPost,
      id: otherPostId,
      url: duplicateUrl,
      authorDiscordId: OTHER_USER_ID,
    });
    expect((await update(duplicateUrl)).status).toBe(200);
    expect(fake.postStore.get(SAMPLE_POST_ID)?.url).toBe(duplicateUrl);
  });

  it("同一ミリ秒内の連続 PATCH でも updatedAt が一意かつ単調増加する", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-01T12:00:00.000Z"));

    const fake = createSeededFakeDb();
    const first = await updatePost(
      SAMPLE_POST_ID,
      { title: "1回目の更新", authorDiscordId: OWNER_ID },
      fake.db,
    );
    const second = await updatePost(
      SAMPLE_POST_ID,
      { title: "2回目の更新", authorDiscordId: OWNER_ID },
      fake.db,
    );

    expect(new Date(first.updatedAt).getTime()).toBeGreaterThan(
      new Date("2026-04-01T12:00:00.000Z").getTime(),
    );
    expect(new Date(second.updatedAt).getTime()).toBeGreaterThan(
      new Date(first.updatedAt).getTime(),
    );
  });

  it("タグ配列を指定した場合は既存タグを差し替え（重複除去含む）、空配列で全解除できる", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      updatePost: (id, input) => updatePost(id, input, fake.db),
    });

    const replaceRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        tags: ["React", "TypeScript", "React"],
        authorDiscordId: OWNER_ID,
      }),
    });
    expect(replaceRes.status).toBe(200);
    expect(postResponseSchema.parse(await replaceRes.json()).tags).toEqual(["React", "TypeScript"]);

    const clearRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        tags: [],
        authorDiscordId: OWNER_ID,
      }),
    });
    expect(clearRes.status).toBe(200);
    expect(postResponseSchema.parse(await clearRes.json()).tags).toEqual([]);
    expect(fake.postTagStore).toEqual([]);
  });

  it("所有者不一致の場合は 403 FORBIDDEN を返し DB を更新しない", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      updatePost: (id, input) => updatePost(id, input, fake.db),
    });

    const res = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        title: "乗っ取りタイトル",
        authorDiscordId: OTHER_USER_ID,
      }),
    });

    expect(res.status).toBe(403);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("FORBIDDEN");
    expect(fake.postStore.get(SAMPLE_POST_ID)?.title).toBe("初期タイトル");
  });

  it("対象 ID が存在しない場合は 404 NOT_FOUND を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      updatePost: (id, input) => updatePost(id, input, fake.db),
    });

    const res = await testApp.request("/api/posts/99999999-9999-4999-8999-999999999999", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        status: "published",
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(res.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("不正な UUID・更新項目なし・不正 URL の場合は 400 BAD_REQUEST を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const updateSpy = vi.fn();
    const testApp = createTestApp({ updatePost: updateSpy });

    const invalidIdRes = await testApp.request("/api/posts/not-a-uuid", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ status: "published", authorDiscordId: OWNER_ID }),
    });
    expect(invalidIdRes.status).toBe(400);

    const emptyUpdateRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });
    expect(emptyUpdateRes.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await emptyUpdateRes.json()).error.message).toBe(
      "更新する項目を1つ以上指定してください",
    );

    const invalidUrlRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ url: "javascript:alert(1)", authorDiscordId: OWNER_ID }),
    });
    expect(invalidUrlRes.status).toBe(400);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("内部認証トークン欠落時は 401、不一致時は 403 を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const mountedApp = createApp();

    const noAuthRes = await mountedApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "published", authorDiscordId: OWNER_ID }),
    });
    expect(noAuthRes.status).toBe(401);

    const badAuthRes = await mountedApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": "wrong-secret",
      },
      body: JSON.stringify({ status: "published", authorDiscordId: OWNER_ID }),
    });
    expect(badAuthRes.status).toBe(403);
  });

  it("タグ更新途中で DB エラーが発生した場合は 500 を返し内部情報を露出しない", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = createFakeDb({
      existingPosts: [
        {
          id: SAMPLE_POST_ID,
          title: "初期タイトル",
          url: "https://example.com/initial",
          comment: "初期コメント",
          status: "wip",
          ogpImageUrl: null,
          authorDiscordId: OWNER_ID,
          createdAt: new Date("2026-04-01T12:00:00.000Z"),
          updatedAt: new Date("2026-04-01T12:00:00.000Z"),
        },
      ],
      failOnPostTagsInsert: true,
    });
    const testApp = createTestApp({
      updatePost: (id, input) => updatePost(id, input, fake.db),
    });

    const res = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        tags: ["TypeScript"],
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(res.status).toBe(500);
    const rawText = await res.text();
    expect(rawText).not.toContain("db connection lost");
    expect(apiErrorResponseSchema.parse(JSON.parse(rawText)).error.code).toBe(
      "INTERNAL_SERVER_ERROR",
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("db connection lost");
  });
});

describe("DELETE /api/posts/:id", () => {
  const originalSecret = process.env.INTERNAL_API_SECRET;
  const OWNER_ID = "123456789012345678";
  const OTHER_USER_ID = "999999999999999999";

  const createSeededFakeDb = () =>
    createFakeDb({
      existingPosts: [
        {
          id: SAMPLE_POST_ID,
          title: "削除対象作品",
          url: "https://example.com/delete-target",
          comment: "",
          status: "wip",
          ogpImageUrl: null,
          authorDiscordId: OWNER_ID,
          createdAt: new Date("2026-04-01T12:00:00.000Z"),
          updatedAt: new Date("2026-04-01T12:00:00.000Z"),
        },
      ],
      existingTags: [{ id: SAMPLE_TAG_TS_ID, name: "TypeScript" }],
      existingPostTags: [{ postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID }],
    });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET;
    } else {
      process.env.INTERNAL_API_SECRET = originalSecret;
    }
  });

  it("所有者が削除リクエストを送ると 204 を返し DB から削除される", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      deletePost: (id, input) => deletePost(id, input, fake.db),
    });

    const res = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(fake.forUpdateCalled).toBe(true);
    expect(fake.postStore.has(SAMPLE_POST_ID)).toBe(false);
    expect(fake.postTagStore).toEqual([]);
  });

  it("所有者が大文字 UUID で削除リクエストを送っても正規化して 204 で削除できる", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const hexPostId = "550e8400-e29b-41d4-a716-446655440001";
    const fake = createFakeDb({
      existingPosts: [
        {
          id: hexPostId,
          title: "削除対象作品",
          url: "https://example.com/delete-target",
          comment: "",
          status: "wip",
          ogpImageUrl: null,
          authorDiscordId: OWNER_ID,
          createdAt: new Date("2026-04-01T12:00:00.000Z"),
          updatedAt: new Date("2026-04-01T12:00:00.000Z"),
        },
      ],
      existingTags: [{ id: SAMPLE_TAG_TS_ID, name: "TypeScript" }],
      existingPostTags: [{ postId: hexPostId, tagId: SAMPLE_TAG_TS_ID }],
    });
    const testApp = createTestApp({
      deletePost: (id, input) => deletePost(id, input, fake.db),
    });

    const res = await testApp.request(`/api/posts/${hexPostId.toUpperCase()}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });

    expect(res.status).toBe(204);
    expect(fake.postStore.has(hexPostId)).toBe(false);
    expect(fake.postTagStore).toEqual([]);
  });

  it("所有者不一致の場合は 403 FORBIDDEN を返し DB から削除しない", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      deletePost: (id, input) => deletePost(id, input, fake.db),
    });

    const res = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: OTHER_USER_ID }),
    });

    expect(res.status).toBe(403);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("FORBIDDEN");
    expect(fake.postStore.has(SAMPLE_POST_ID)).toBe(true);
  });

  it("対象 ID が存在しない場合は 404 NOT_FOUND を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createSeededFakeDb();
    const testApp = createTestApp({
      deletePost: (id, input) => deletePost(id, input, fake.db),
    });

    const res = await testApp.request("/api/posts/99999999-9999-4999-8999-999999999999", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });

    expect(res.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("不正な UUID または authorDiscordId 欠落時は 400 BAD_REQUEST を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const deleteSpy = vi.fn();
    const testApp = createTestApp({ deletePost: deleteSpy });

    const invalidIdRes = await testApp.request("/api/posts/invalid-id", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });
    expect(invalidIdRes.status).toBe(400);

    const missingAuthorRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({}),
    });
    expect(missingAuthorRes.status).toBe(400);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("内部認証トークン欠落時は 401、不一致時は 403 を返す", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const mountedApp = createApp();

    const noAuthRes = await mountedApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });
    expect(noAuthRes.status).toBe(401);

    const badAuthRes = await mountedApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": "wrong-secret",
      },
      body: JSON.stringify({ authorDiscordId: OWNER_ID }),
    });
    expect(badAuthRes.status).toBe(403);
  });
});

describe("メタデータ抽出の接続分離・冪等性スキップ・403/404 スキップ", () => {
  const originalSecret = process.env.INTERNAL_API_SECRET;
  const OWNER_ID = "123456789012345678";
  const OTHER_USER_ID = "999999999999999999";

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalSecret === undefined) {
      delete process.env.INTERNAL_API_SECRET;
    } else {
      process.env.INTERNAL_API_SECRET = originalSecret;
    }
  });

  it("POST / で DB 接続を閉じた後に GitHub 抽出を実行し、抽出失敗時も 201 で作品が残る", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createFakeDb();
    let activeDbConnections = 0;
    const connectionEvents: string[] = [];

    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => {
        activeDbConnections += 1;
        connectionEvents.push("db:open");
        try {
          return await operation(fake.db);
        } finally {
          activeDbConnections -= 1;
          connectionEvents.push("db:close");
        }
      },
      extractMetadata: vi.fn(async () => {
        expect(activeDbConnections).toBe(0);
        connectionEvents.push("extract");
        throw new Error("unexpected worker error during GitHub fetch");
      }),
    });

    const res = await testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        title: "接続分離作品",
        url: "https://github.com/logeek/gallery",
        comment: "DB 接続閉鎖テスト",
        status: "published",
        tags: ["Manual"],
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(res.status).toBe(201);
    const body = postResponseSchema.parse(await res.json());
    expect(body.tags).toEqual(["Manual"]);
    expect(fake.postStore.has(SAMPLE_POST_ID)).toBe(true);
    expect(connectionEvents).toEqual(["db:open", "db:close", "extract"]);
  });

  it("POST / で外部抽出完了前に PATCH で URL 変更された場合、遅延した抽出結果で上書きしない", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createFakeDb();
    let resolveDelayed!: (value: { tags: string[]; ogpImageUrl: null }) => void;
    let markExtractionStarted!: () => void;
    const extractionStarted = new Promise<void>((resolve) => {
      markExtractionStarted = resolve;
    });
    const extractMetadata = vi.fn((url: string) => {
      if (url === "https://github.com/logeek/old-repo") {
        markExtractionStarted();
        return new Promise<{ tags: string[]; ogpImageUrl: null }>((resolve) => {
          resolveDelayed = resolve;
        });
      }
      return Promise.resolve({ tags: [], ogpImageUrl: null });
    });

    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(fake.db),
      extractMetadata,
    });

    const postPromise = testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        title: "遅延抽出レース作品",
        url: "https://github.com/logeek/old-repo",
        comment: "",
        status: "published",
        tags: ["Manual"],
        authorDiscordId: OWNER_ID,
      }),
    });

    // POST の Phase 1 コミット完了・外部抽出開始後に PATCH で URL を別 URL へ変更する
    await extractionStarted;
    const patchRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        url: "https://example.com/non-github",
        authorDiscordId: OWNER_ID,
      }),
    });
    expect(patchRes.status).toBe(200);

    resolveDelayed({ tags: ["StaleLang"], ogpImageUrl: null });
    await postPromise;

    expect(fake.postStore.get(SAMPLE_POST_ID)?.url).toBe("https://example.com/non-github");
    expect(fake.postTagStore).toEqual([{ postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID }]);
  });

  it("PATCH / で 404 / 403 の場合は外部メタデータ抽出を実行せず、URL 変更時のみ旧自動タグを入れ替える", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const rustTagId = "55555555-5555-4555-8555-555555555555";
    const fake = createFakeDb({
      existingPosts: [
        {
          id: SAMPLE_POST_ID,
          title: "Rust Tool",
          url: "https://github.com/logeek/rust-tool",
          comment: "",
          status: "published",
          ogpImageUrl: null,
          authorDiscordId: OWNER_ID,
          createdAt: new Date("2026-04-01T12:00:00.000Z"),
          updatedAt: new Date("2026-04-01T12:00:00.000Z"),
        },
      ],
      existingTags: [
        { id: SAMPLE_TAG_TS_ID, name: "Manual" },
        { id: rustTagId, name: "Rust" },
      ],
      existingPostTags: [
        { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID, source: "manual" },
        { postId: SAMPLE_POST_ID, tagId: rustTagId, source: "auto" },
      ],
    });
    const extractMetadata = vi.fn().mockResolvedValue({ tags: ["Go"], ogpImageUrl: null });

    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(fake.db),
      extractMetadata,
    });

    const notFoundRes = await testApp.request("/api/posts/99999999-9999-4999-8999-999999999999", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        url: "https://github.com/logeek/go-tool",
        authorDiscordId: OWNER_ID,
      }),
    });
    expect(notFoundRes.status).toBe(404);
    expect(extractMetadata).not.toHaveBeenCalled();

    const forbiddenRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        url: "https://github.com/logeek/go-tool",
        authorDiscordId: OTHER_USER_ID,
      }),
    });
    expect(forbiddenRes.status).toBe(403);
    expect(extractMetadata).not.toHaveBeenCalled();

    const okRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        url: "https://github.com/logeek/go-tool",
        authorDiscordId: OWNER_ID,
      }),
    });
    expect(okRes.status).toBe(200);
    const updated = postResponseSchema.parse(await okRes.json());
    expect(updated.tags).toEqual(["Manual", "Go"]);
    expect(extractMetadata).toHaveBeenCalledTimes(1);
    expect(fake.postTagStore.some((row) => row.tagId === rustTagId)).toBe(false);
    expect(fake.postTagStore).toEqual([
      { postId: SAMPLE_POST_ID, tagId: SAMPLE_TAG_TS_ID, source: "manual" },
      expect.objectContaining({ postId: SAMPLE_POST_ID, source: "auto" }),
    ]);
  });

  it("Idempotency-Key 付き POST / でも WebSocket には自動タグ反映後の post.created を配信し、再送時は重複配信しない", async () => {
    process.env.INTERNAL_API_SECRET = TEST_SECRET;
    const fake = createFakeDb();
    const emittedEvents: PostDiffEvent[] = [];
    const extractMetadata = vi.fn().mockResolvedValue({
      tags: ["TypeScript", "Go"],
      ogpImageUrl: null,
    });

    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(fake.db),
      extractMetadata,
      notifyPostEvent: (event) => {
        emittedEvents.push(event);
      },
    });

    const payload = {
      title: "冪等性と自動タグ配信",
      url: "https://github.com/logeek/realtime-tags",
      comment: "初回は自動タグ反映後を配信",
      status: "published",
      tags: ["Manual"],
      authorDiscordId: OWNER_ID,
    };

    const firstRes = await testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
        "Idempotency-Key": "idem-ws-enrich-1",
      },
      body: JSON.stringify(payload),
    });

    expect(firstRes.status).toBe(201);
    const firstBody = postResponseSchema.parse(await firstRes.json());
    expect(firstBody.tags).toEqual(["Manual"]);
    expect(emittedEvents).toHaveLength(1);
    expect(emittedEvents[0]).toMatchObject({
      type: "post.created",
      post: {
        id: SAMPLE_POST_ID,
        tags: ["Manual", "TypeScript", "Go"],
      },
    });

    const replayRes = await testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
        "Idempotency-Key": "idem-ws-enrich-1",
      },
      body: JSON.stringify(payload),
    });

    expect(replayRes.status).toBe(201);
    expect(replayRes.headers.get("Idempotency-Replayed")).toBe("true");
    expect(postResponseSchema.parse(await replayRes.json())).toEqual(firstBody);
    expect(emittedEvents).toHaveLength(1);
    expect(extractMetadata).toHaveBeenCalledTimes(1);
  });

  it("POST / と PATCH /:id で投稿者の authors.githubUsername と GITHUB_TOKEN をメタデータ抽出へ引き渡す", async () => {
    const fake = createFakeDb({
      existingAuthors: [{ discordUserId: OWNER_ID, githubUsername: "alice-dev" }],
    });
    const extractMetadata = vi
      .fn()
      .mockResolvedValueOnce({
        tags: ["TypeScript", "Next.js", "Vercel"],
        ogpImageUrl: null,
        preserveExistingAutoTags: false,
        preserveExistingOgp: true,
      })
      .mockResolvedValueOnce({
        tags: ["Python", "FastAPI"],
        ogpImageUrl: null,
        preserveExistingAutoTags: false,
        preserveExistingOgp: true,
      });

    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(fake.db),
      extractMetadata,
      envReader: {
        getInternalApiSecret: () => TEST_SECRET,
        getGithubToken: () => "ghp_route_token_value",
      },
    });

    const createRes = await testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        title: "作者GitHub連携作品",
        url: "https://my-app.vercel.app/",
        comment: "自動タグ補完テスト",
        status: "published",
        tags: ["Demo"],
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(createRes.status).toBe(201);
    const createdBody = postResponseSchema.parse(await createRes.json());
    expect(createdBody.tags).toEqual(["Demo", "TypeScript", "Next.js", "Vercel"]);
    expect(extractMetadata).toHaveBeenNthCalledWith(1, "https://my-app.vercel.app/", {
      authorGithubUsername: "alice-dev",
      githubToken: "ghp_route_token_value",
    });

    const patchRes = await testApp.request(`/api/posts/${SAMPLE_POST_ID}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        url: "https://ml-api.onrender.com/",
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(patchRes.status).toBe(200);
    const patchedBody = postResponseSchema.parse(await patchRes.json());
    expect(patchedBody.tags).toEqual(["Demo", "Python", "FastAPI"]);
    expect(extractMetadata).toHaveBeenNthCalledWith(2, "https://ml-api.onrender.com/", {
      authorGithubUsername: "alice-dev",
      githubToken: "ghp_route_token_value",
    });
  });

  it("メタデータ解析中に /profile で X 連携を解除した場合、WebSocket へ古い X リンクを配信しない", async () => {
    const fake = createFakeDb();
    let currentAuthor: {
      displayName: string;
      githubUsername: string | null;
      xUsername: string | null;
    } | null = {
      displayName: "Kento",
      githubUsername: "kento-dev",
      xUsername: "old_x_handle",
    };

    const dbWithDirectSelect = {
      transaction: fake.db.transaction,
      select: () => ({
        from: () => ({
          where: async () => (currentAuthor ? [currentAuthor] : []),
        }),
      }),
    } as unknown as Database;

    let releaseExtract!: () => void;
    const extractMetadata = vi.fn().mockImplementation(
      () =>
        new Promise<{
          tags: string[];
          ogpImageUrl: null;
          preserveExistingAutoTags: boolean;
          preserveExistingOgp: boolean;
        }>((resolve) => {
          releaseExtract = () =>
            resolve({
              tags: ["TypeScript"],
              ogpImageUrl: null,
              preserveExistingAutoTags: false,
              preserveExistingOgp: true,
            });
        }),
    );

    const emittedEvents: PostDiffEvent[] = [];
    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(dbWithDirectSelect),
      extractMetadata,
      notifyPostEvent: (event) => {
        emittedEvents.push(event);
      },
    });

    const responsePromise = testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        title: "解析中プロフィール変更作品",
        url: "https://example.com/profile-race",
        comment: "",
        status: "published",
        tags: [],
        authorDiscordId: OWNER_ID,
      }),
    });

    await vi.waitFor(() => {
      expect(typeof releaseExtract).toBe("function");
    });

    // 解析中に /profile で X 連携が解除される
    currentAuthor = {
      displayName: "Kento",
      githubUsername: "kento-dev",
      xUsername: null,
    };
    releaseExtract();

    const res = await responsePromise;
    expect(res.status).toBe(201);
    expect(emittedEvents).toHaveLength(1);
    const createdEvent = emittedEvents[0];
    expect(createdEvent?.type).toBe("post.created");
    if (createdEvent?.type === "post.created") {
      expect(createdEvent.post.author).toEqual({
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: null,
      });
    }
  });

  it("作者情報の再取得に失敗した場合は、Phase 1 の古い SNS リンクを配信せず author を省略する", async () => {
    const fake = createFakeDb();
    let authorSelectCount = 0;

    const dbWithFlakyAuthorSelect = {
      transaction: fake.db.transaction,
      select: () => ({
        from: () => ({
          where: async () => {
            authorSelectCount += 1;
            if (authorSelectCount === 1) {
              return [
                {
                  displayName: "Kento",
                  githubUsername: "kento-dev",
                  xUsername: "old_x_handle",
                },
              ];
            }
            throw Object.assign(new Error("permission denied for table authors"), {
              code: "42501",
            });
          },
        }),
      }),
    } as unknown as Database;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const emittedEvents: PostDiffEvent[] = [];
    try {
      const testApp = createTestApp({
        internalApiSecret: TEST_SECRET,
        resolveDbRunner: () => async (operation) => operation(dbWithFlakyAuthorSelect),
        extractMetadata: vi.fn().mockResolvedValue({
          tags: ["TypeScript"],
          ogpImageUrl: null,
          preserveExistingAutoTags: false,
          preserveExistingOgp: true,
        }),
        notifyPostEvent: (event) => {
          emittedEvents.push(event);
        },
      });

      const res = await testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({
          title: "再取得失敗作品",
          url: "https://example.com/profile-fail",
          comment: "",
          status: "published",
          tags: [],
          authorDiscordId: OWNER_ID,
        }),
      });

      expect(res.status).toBe(201);
      expect(authorSelectCount).toBe(2);
      expect(emittedEvents).toHaveLength(1);
      const createdEvent = emittedEvents[0];
      expect(createdEvent?.type).toBe("post.created");
      if (createdEvent?.type === "post.created") {
        expect(createdEvent.post.author).toBeUndefined();
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("お題ガチャ作品を Idempotency-Key 付きで登録し自動タグが0件でも、初回の post.created 配信に author が含まれる", async () => {
    const fake = createFakeDb();
    const challengeId = "77777777-7777-4777-8777-777777777777";
    const challengePrompt = {
      theme: "星",
      format: "ゲーム",
      rule: "1画面完結",
      level: "easy" as const,
    };

    const gachaAwareDb = {
      select: () => ({
        from: (table: unknown) => {
          if (table === authors) {
            return {
              where: async () => [
                {
                  displayName: "Kento",
                  githubUsername: "kento-dev",
                  xUsername: "kento_x",
                },
              ],
            };
          }
          return { where: async () => [] };
        },
      }),
      transaction: <T>(callback: (trx: unknown) => Promise<T>): Promise<T> =>
        fake.db.transaction((baseTx) => {
          const wrappedTx = Object.assign(Object.create(Object.getPrototypeOf(baseTx)), baseTx, {
            select: (fields?: Record<string, unknown>) => ({
              from: (table: unknown) => {
                if (table === gachaPlayers) {
                  return {
                    where: () => ({
                      for: async () => [{ active: { id: challengeId, ...challengePrompt } }],
                    }),
                  };
                }
                return (
                  baseTx as unknown as {
                    select: (f?: Record<string, unknown>) => { from: (t: unknown) => unknown };
                  }
                )
                  .select(fields)
                  .from(table);
              },
            }),
            update: (table: unknown) => {
              if (table === gachaPlayers) {
                return {
                  set: () => ({
                    where: async () => [],
                  }),
                };
              }
              return (baseTx as unknown as { update: (t: unknown) => unknown }).update(table);
            },
          });
          return callback(wrappedTx);
        }),
    } as unknown as Database;

    const emittedEvents: PostDiffEvent[] = [];
    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(gachaAwareDb),
      extractMetadata: vi.fn().mockResolvedValue({
        tags: [],
        ogpImageUrl: null,
        preserveExistingAutoTags: true,
        preserveExistingOgp: true,
      }),
      notifyPostEvent: (event) => {
        emittedEvents.push(event);
      },
    });

    const res = await testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
        "Idempotency-Key": "gacha-discord-req-1",
      },
      body: JSON.stringify({
        title: "星屑ゲーム",
        url: "https://example.com/star-game",
        comment: "ガチャ挑戦作品",
        status: "published",
        tags: [],
        challengeId,
        authorDiscordId: OWNER_ID,
      }),
    });

    expect(res.status).toBe(201);
    expect(emittedEvents.length).toBeGreaterThanOrEqual(1);
    const createdEvent = emittedEvents[0];
    expect(createdEvent?.type).toBe("post.created");
    if (createdEvent?.type === "post.created") {
      expect(createdEvent.completedChallengeId).toBe(challengeId);
      expect(createdEvent.post.prompt).toEqual(challengePrompt);
      expect(createdEvent.post.author).toEqual({
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: "https://x.com/kento_x",
      });
    }
  });

  it("メタデータ抽出結果が0件でも、解析中に /profile を初登録した場合は最新の author が反映・配信される", async () => {
    const fake = createFakeDb();
    let currentAuthor: {
      displayName: string;
      githubUsername: string | null;
      xUsername: string | null;
    } | null = null;

    const dbWithDirectSelect = {
      transaction: fake.db.transaction,
      select: () => ({
        from: () => ({
          where: async () => (currentAuthor ? [currentAuthor] : []),
        }),
      }),
    } as unknown as Database;

    let releaseExtract!: () => void;
    const extractMetadata = vi.fn().mockImplementation(
      () =>
        new Promise<{
          tags: string[];
          ogpImageUrl: null;
          preserveExistingAutoTags: boolean;
          preserveExistingOgp: boolean;
        }>((resolve) => {
          releaseExtract = () =>
            resolve({
              tags: [],
              ogpImageUrl: null,
              preserveExistingAutoTags: true,
              preserveExistingOgp: true,
            });
        }),
    );

    const emittedEvents: PostDiffEvent[] = [];
    const testApp = createTestApp({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (operation) => operation(dbWithDirectSelect),
      extractMetadata,
      notifyPostEvent: (event) => {
        emittedEvents.push(event);
      },
    });

    const responsePromise = testApp.request("/api/posts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": TEST_SECRET,
      },
      body: JSON.stringify({
        title: "解析中初登録作品",
        url: "https://example.com/first-profile-race",
        comment: "",
        status: "published",
        tags: [],
        authorDiscordId: OWNER_ID,
      }),
    });

    await vi.waitFor(() => {
      expect(typeof releaseExtract).toBe("function");
    });

    // 解析中に /profile を初めて登録する
    currentAuthor = {
      displayName: "Kento",
      githubUsername: "kento-dev",
      xUsername: "kento_x",
    };
    releaseExtract();

    const res = await responsePromise;
    expect(res.status).toBe(201);
    const body = postResponseSchema.parse(await res.json());
    const expectedAuthor = {
      displayName: "Kento",
      githubUrl: "https://github.com/kento-dev",
      xUrl: "https://x.com/kento_x",
    };
    expect(body.author).toEqual(expectedAuthor);
    expect(emittedEvents).toHaveLength(1);
    const createdEvent = emittedEvents[0];
    expect(createdEvent?.type).toBe("post.created");
    if (createdEvent?.type === "post.created") {
      expect(createdEvent.post.author).toEqual(expectedAuthor);
    }
  });

  it("メタデータ抽出が例外で失敗した場合でも、解析中に /profile を初登録していれば最新の author が反映・配信される", async () => {
    const fake = createFakeDb();
    let currentAuthor: {
      displayName: string;
      githubUsername: string | null;
      xUsername: string | null;
    } | null = null;

    const dbWithDirectSelect = {
      transaction: fake.db.transaction,
      select: () => ({
        from: () => ({
          where: async () => (currentAuthor ? [currentAuthor] : []),
        }),
      }),
    } as unknown as Database;

    let rejectExtract!: (reason?: unknown) => void;
    const extractMetadata = vi.fn().mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectExtract = reject;
        }),
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const emittedEvents: PostDiffEvent[] = [];
    try {
      const testApp = createTestApp({
        internalApiSecret: TEST_SECRET,
        resolveDbRunner: () => async (operation) => operation(dbWithDirectSelect),
        extractMetadata,
        notifyPostEvent: (event) => {
          emittedEvents.push(event);
        },
      });

      const responsePromise = testApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({
          title: "抽出失敗時初登録作品",
          url: "https://example.com/extract-error-profile-race",
          comment: "",
          status: "published",
          tags: [],
          authorDiscordId: OWNER_ID,
        }),
      });

      await vi.waitFor(() => {
        expect(typeof rejectExtract).toBe("function");
      });

      currentAuthor = {
        displayName: "Kento",
        githubUsername: "kento-dev",
        xUsername: "kento_x",
      };
      rejectExtract(new Error("GitHub API timeout"));

      const res = await responsePromise;
      expect(res.status).toBe(201);
      const body = postResponseSchema.parse(await res.json());
      const expectedAuthor = {
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: "https://x.com/kento_x",
      };
      expect(body.author).toEqual(expectedAuthor);
      expect(emittedEvents).toHaveLength(1);
      const createdEvent = emittedEvents[0];
      expect(createdEvent?.type).toBe("post.created");
      if (createdEvent?.type === "post.created") {
        expect(createdEvent.post.author).toEqual(expectedAuthor);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });
});

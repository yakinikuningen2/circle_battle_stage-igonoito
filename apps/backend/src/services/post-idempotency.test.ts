import {
  apiErrorResponseSchema,
  createPostInputSchema,
  postResponseSchema,
  type PostResponse,
} from "@logeek/shared";
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../db/client";
import { authors, postIdempotencyKeys, postTags, posts, tags } from "../db/schema";
import { handleError, handleNotFound } from "../middleware/error-handler";
import { createPostsWriteRoutes } from "../routes/posts-write";
import type { BackendAppEnv } from "../types/bindings";
import {
  computeCreatePostRequestHash,
  computeLegacyCreatePostRequestHash,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_KEY_TTL_MS,
  IDEMPOTENCY_REPLAYED_HEADER,
} from "../utils/idempotency";
import { createPost, createPostWithIdempotency, deletePost } from "./post-write-service";

const TEST_SECRET = "super-secret-internal-token-value";
const AUTHOR_ID = "123456789012345678";
const OTHER_AUTHOR_ID = "987654321098765432";
const FIXED_NOW = new Date("2026-12-11T00:00:00.000Z");

interface FakePostRecord {
  id: string;
  title: string;
  url: string;
  comment: string;
  status: "wip" | "published";
  ogpImageUrl: string | null;
  authorDiscordId: string;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeIdempotencyRecord {
  key: string;
  requestHash: string;
  postId: string | null;
  responsePayload: unknown;
  createdAt: Date;
  expiresAt: Date;
}

interface FakeIdempotencyDbOptions {
  failOnPostInsert?: boolean;
  emptyPostReturning?: boolean;
  corruptInsertedPostUrl?: string;
  failOnTagsInsert?: boolean;
  failOnPostTagsInsert?: boolean;
  dropTagNamesOnLink?: readonly string[];
  failOnIdempotencyUpdate?: boolean;
  emptyIdempotencyUpdateReturning?: boolean;
  missingExistingAfterConflict?: boolean;
  initialIdempotencyRecords?: FakeIdempotencyRecord[];
}

const extractStringParams = (condition: unknown): string[] => {
  const params: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") {
      return;
    }
    if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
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

const pgDialect = new PgDialect();

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 単一トランザクションのロールバック復元、ON DELETE CASCADE / SET NULL、
 * および post_idempotency_keys_post_id_payload_check 相当の制約チェックを模倣するテスト用 DB。
 * ※ 並行トランザクション間の実際のロック待機・READ COMMITTED 可視性は Step 6 の実 PostgreSQL で検証する。
 */
const createTransactionalFakeDb = (options: FakeIdempotencyDbOptions = {}) => {
  let postStore = new Map<string, FakePostRecord>();
  let tagStore = new Map<string, string>();
  let postTagStore: Array<{ postId: string; tagId: string }> = [];
  let idempotencyStore = new Map<string, FakeIdempotencyRecord>(
    (options.initialIdempotencyRecords ?? []).map((record) => [
      record.key,
      structuredClone(record),
    ]),
  );

  let postSeq = 0;
  let tagSeq = 0;
  let transactionCount = 0;
  let rolledBackCount = 0;
  let postsInsertCount = 0;
  let tagsInsertCount = 0;
  let postTagsInsertCount = 0;
  let idempotencyInsertCount = 0;
  let idempotencyUpdateCount = 0;
  const finalizedUpdatePayloads: Array<{ postId: unknown; responsePayload: unknown }> = [];
  const transactionConfigs: unknown[] = [];

  const createTx = (
    draftPosts: Map<string, FakePostRecord>,
    draftTags: Map<string, string>,
    draftPostTags: Array<{ postId: string; tagId: string }>,
    draftIdempotency: Map<string, FakeIdempotencyRecord>,
  ) => ({
    execute: async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      const compiled = pgDialect.sqlToQuery(query);
      if (compiled.sql.startsWith("select pg_advisory_xact_lock(")) {
        return { rows: [], rowCount: 1 };
      }

      if (compiled.sql.startsWith('insert into "tags"')) {
        tagsInsertCount += 1;
        if (options.failOnTagsInsert) {
          throw new Error("db error during tags insert");
        }
        const tagNames = compiled.params[0] as string[];
        let insertedCount = 0;
        for (const name of tagNames) {
          if (!draftTags.has(name)) {
            tagSeq += 1;
            draftTags.set(name, `22222222-2222-4222-8222-${String(tagSeq).padStart(12, "0")}`);
            insertedCount += 1;
          }
        }
        return { rows: [], rowCount: insertedCount };
      }

      if (compiled.sql.startsWith('insert into "post_tags"')) {
        postTagsInsertCount += 1;
        if (options.failOnPostTagsInsert) {
          throw new Error("db error during post_tags insert");
        }
        const hasSourceColumn = compiled.sql.includes('"source"');
        const postId = compiled.params[0] as string;
        const tagNames = (hasSourceColumn ? compiled.params[2] : compiled.params[1]) as string[];
        const dropped = new Set(options.dropTagNamesOnLink ?? []);
        let insertedCount = 0;
        for (const name of tagNames) {
          if (dropped.has(name)) {
            continue;
          }
          const tagId = draftTags.get(name);
          if (!tagId) {
            continue;
          }
          if (
            !draftPostTags.some(
              (existing) => existing.postId === postId && existing.tagId === tagId,
            )
          ) {
            draftPostTags.push({ postId, tagId });
            insertedCount += 1;
          }
        }
        return { rows: [], rowCount: insertedCount };
      }

      throw new Error(`Unexpected execute SQL: ${compiled.sql}`);
    },
    insert: (table: unknown) => ({
      values: (values: unknown) => {
        if (table === postIdempotencyKeys) {
          idempotencyInsertCount += 1;
          const row = values as {
            key: string;
            requestHash: string;
            postId: string | null;
            responsePayload: unknown;
            expiresAt: Date;
          };
          return {
            onConflictDoNothing: () => ({
              returning: async () => {
                if (draftIdempotency.has(row.key)) {
                  return [];
                }
                const record: FakeIdempotencyRecord = {
                  key: row.key,
                  requestHash: row.requestHash,
                  postId: row.postId ?? null,
                  responsePayload: row.responsePayload ?? null,
                  createdAt: FIXED_NOW,
                  expiresAt: row.expiresAt,
                };
                draftIdempotency.set(row.key, record);
                return [{ key: row.key }];
              },
            }),
          };
        }

        if (table === posts) {
          postsInsertCount += 1;
          const row = values as Record<string, unknown>;
          return {
            returning: async () => {
              if (options.failOnPostInsert) {
                throw new Error("db error during posts insert");
              }
              if (options.emptyPostReturning) {
                return [];
              }
              postSeq += 1;
              const id = `11111111-1111-4111-8111-${String(postSeq).padStart(12, "0")}`;
              const created: FakePostRecord = {
                id,
                title: row.title as string,
                url: options.corruptInsertedPostUrl ?? (row.url as string),
                comment: row.comment as string,
                status: row.status as "wip" | "published",
                ogpImageUrl: null,
                authorDiscordId: row.authorDiscordId as string,
                createdAt: FIXED_NOW,
                updatedAt: FIXED_NOW,
              };
              draftPosts.set(id, created);
              return [created];
            },
          };
        }

        if (table === tags) {
          tagsInsertCount += 1;
          const rows = values as Array<{ name: string }>;
          return {
            onConflictDoNothing: async () => {
              if (options.failOnTagsInsert) {
                throw new Error("db error during tags insert");
              }
              for (const row of rows) {
                if (!draftTags.has(row.name)) {
                  tagSeq += 1;
                  draftTags.set(
                    row.name,
                    `22222222-2222-4222-8222-${String(tagSeq).padStart(12, "0")}`,
                  );
                }
              }
            },
          };
        }

        if (table === postTags) {
          postTagsInsertCount += 1;
          const rows = values as Array<{ postId: string; tagId: string }>;
          return {
            onConflictDoNothing: async () => {
              if (options.failOnPostTagsInsert) {
                throw new Error("db error during post_tags insert");
              }
              for (const row of rows) {
                if (
                  !draftPostTags.some(
                    (existing) => existing.postId === row.postId && existing.tagId === row.tagId,
                  )
                ) {
                  draftPostTags.push(row);
                }
              }
            },
          };
        }

        throw new Error("Unexpected insert table");
      },
    }),
    update: (table: unknown) => {
      if (table !== postIdempotencyKeys) {
        throw new Error("Unexpected update table");
      }
      return {
        set: (values: { postId?: string | null; responsePayload?: unknown }) => ({
          where: (condition: unknown) => ({
            returning: async () => {
              idempotencyUpdateCount += 1;
              finalizedUpdatePayloads.push({
                postId: values.postId,
                responsePayload: values.responsePayload,
              });

              if (options.failOnIdempotencyUpdate) {
                throw new Error("db error during post_idempotency_keys update");
              }
              if (options.emptyIdempotencyUpdateReturning) {
                return [];
              }

              const [targetKey] = extractStringParams(condition);
              if (!targetKey) {
                return [];
              }
              const current = draftIdempotency.get(targetKey);
              if (!current) {
                return [];
              }

              const nextPostId = values.postId !== undefined ? values.postId : current.postId;
              const nextPayload =
                values.responsePayload !== undefined
                  ? values.responsePayload
                  : current.responsePayload;

              // CHECK 制約 post_idempotency_keys_post_id_payload_check と同一条件を検証
              if (nextPostId !== null && !isJsonObject(nextPayload)) {
                throw new Error("CHECK constraint violation: post_id requires JSON object payload");
              }

              draftIdempotency.set(targetKey, {
                ...current,
                postId: nextPostId,
                responsePayload: structuredClone(nextPayload),
              });
              return [{ key: targetKey }];
            },
          }),
        }),
      };
    },
    delete: (table: unknown) => ({
      where: (condition: unknown) => {
        if (table !== posts) {
          throw new Error("Unexpected delete table");
        }
        const [targetId, expectedAuthorId] = extractStringParams(condition);
        return {
          returning: async () => {
            if (!targetId) {
              return [];
            }
            const current = draftPosts.get(targetId);
            if (!current || (expectedAuthorId && current.authorDiscordId !== expectedAuthorId)) {
              return [];
            }
            draftPosts.delete(targetId);
            // ON DELETE CASCADE on post_tags
            for (let i = draftPostTags.length - 1; i >= 0; i -= 1) {
              if (draftPostTags[i]?.postId === targetId) {
                draftPostTags.splice(i, 1);
              }
            }
            // ON DELETE SET NULL on post_idempotency_keys.post_id
            for (const [k, rec] of draftIdempotency.entries()) {
              if (rec.postId === targetId) {
                draftIdempotency.set(k, { ...rec, postId: null });
              }
            }
            return [{ id: targetId }];
          },
        };
      },
    }),
    select: () => ({
      from: (table: unknown) => {
        if (table === postIdempotencyKeys) {
          return {
            where: async (condition: unknown) => {
              if (options.missingExistingAfterConflict) {
                return [];
              }
              const [targetKey] = extractStringParams(condition);
              if (!targetKey) {
                return [];
              }
              const found = draftIdempotency.get(targetKey);
              return found ? [structuredClone(found)] : [];
            },
          };
        }
        if (table === tags) {
          return {
            where: async () =>
              Array.from(draftTags.entries()).map(([name, id]) => ({
                id,
                name,
              })),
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
                const found = draftPosts.get(targetId);
                return found ? [structuredClone(found)] : [];
              };
              return {
                limit: async (limit: number) => {
                  const [authorId, url, exceptPostId] = extractStringParams(condition);
                  return Array.from(draftPosts.values())
                    .filter(
                      (row) =>
                        row.authorDiscordId === authorId &&
                        row.url === url &&
                        row.id !== exceptPostId,
                    )
                    .slice(0, limit);
                },
                for: () => resolveRows(),
              };
            },
          };
        }
        if (table === authors) {
          return {
            where: async () => [],
          };
        }
        throw new Error("Unexpected select table");
      },
    }),
  });

  const db = {
    transaction: async <T>(
      callback: (trx: ReturnType<typeof createTx>) => Promise<T>,
      config?: unknown,
    ) => {
      transactionCount += 1;
      transactionConfigs.push(config);
      const draftPosts = new Map(
        Array.from(postStore.entries()).map(([k, v]) => [k, structuredClone(v)]),
      );
      const draftTags = new Map(tagStore);
      const draftPostTags = postTagStore.map((row) => ({ ...row }));
      const draftIdempotency = new Map(
        Array.from(idempotencyStore.entries()).map(([k, v]) => [k, structuredClone(v)]),
      );

      try {
        const result = await callback(
          createTx(draftPosts, draftTags, draftPostTags, draftIdempotency),
        );
        postStore = draftPosts;
        tagStore = draftTags;
        postTagStore = draftPostTags;
        idempotencyStore = draftIdempotency;
        return result;
      } catch (error) {
        rolledBackCount += 1;
        throw error;
      }
    },
  } as unknown as Database;

  return {
    db,
    get postStore() {
      return postStore;
    },
    get tagStore() {
      return tagStore;
    },
    get postTagStore() {
      return postTagStore;
    },
    get idempotencyStore() {
      return idempotencyStore;
    },
    get transactionCount() {
      return transactionCount;
    },
    get rolledBackCount() {
      return rolledBackCount;
    },
    get postsInsertCount() {
      return postsInsertCount;
    },
    get tagsInsertCount() {
      return tagsInsertCount;
    },
    get postTagsInsertCount() {
      return postTagsInsertCount;
    },
    get idempotencyInsertCount() {
      return idempotencyInsertCount;
    },
    get idempotencyUpdateCount() {
      return idempotencyUpdateCount;
    },
    finalizedUpdatePayloads,
    transactionConfigs,
  };
};

const createRouteApp = (fakeDb: Database): Hono<BackendAppEnv> => {
  const app = new Hono<BackendAppEnv>();
  app.onError(handleError);
  app.notFound(handleNotFound);
  app.route(
    "/api/posts",
    createPostsWriteRoutes({
      internalApiSecret: TEST_SECRET,
      resolveDbRunner: () => async (fn) => fn(fakeDb),
    }),
  );
  return app;
};

const sampleRequestBody = {
  title: "LoGeek Gallery",
  url: "https://example.com/logeek",
  comment: "ハッカソン作品です",
  status: "published" as const,
  tags: ["TypeScript", "Hono", "TypeScript"],
  authorDiscordId: AUTHOR_ID,
};

describe("POST /api/posts 冪等性制御（Idempotency-Key）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("正常系・リプレイ・後方互換性", () => {
    it("初回登録は 201・Idempotency-Replayed なしで単一トランザクション完結し、post_id と response_payload を同一 UPDATE で保存する", async () => {
      const fake = createTransactionalFakeDb();
      const input = createPostInputSchema.parse(sampleRequestBody);

      const result = await createPostWithIdempotency(input, fake.db, {
        idempotencyKey: "1324567890123456789",
        now: () => FIXED_NOW,
      });

      expect(result.replayed).toBe(false);
      expect(postResponseSchema.parse(result.post)).toEqual(result.post);
      expect(fake.transactionCount).toBe(1);
      expect(fake.rolledBackCount).toBe(0);
      expect(fake.postStore.size).toBe(1);
      expect(fake.postTagStore).toHaveLength(2);
      expect(fake.idempotencyUpdateCount).toBe(1);
      expect(fake.finalizedUpdatePayloads).toEqual([
        {
          postId: result.post.id,
          responsePayload: result.post,
        },
      ]);

      const stored = fake.idempotencyStore.get("1324567890123456789");
      expect(stored?.postId).toBe(result.post.id);
      expect(stored?.requestHash).toBe(computeCreatePostRequestHash(input));
      expect(stored?.responsePayload).toEqual(result.post);
      expect(stored?.expiresAt.getTime()).toBe(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS);
    });

    it("デプロイ前に旧ハッシュ（大文字・小文字区別タグ）で保存された既存冪等キーの再送を 409 にせずリプレイ成功させる", async () => {
      const legacyBody = {
        ...sampleRequestBody,
        tags: ["React", "react"],
      };
      const legacyInput = createPostInputSchema.parse(legacyBody);
      const savedPostId = "11111111-1111-4111-8111-000000000077";
      const savedResponse: PostResponse = {
        id: savedPostId,
        title: legacyInput.title,
        url: legacyInput.url,
        comment: legacyInput.comment,
        status: legacyInput.status,
        tags: ["React", "react"],
        ogpImageUrl: null,
        createdAt: FIXED_NOW.toISOString(),
        updatedAt: FIXED_NOW.toISOString(),
      };
      const key = "legacy-predeploy-key-001";
      const fake = createTransactionalFakeDb({
        initialIdempotencyRecords: [
          {
            key,
            requestHash: computeLegacyCreatePostRequestHash(legacyInput),
            postId: savedPostId,
            responsePayload: savedResponse,
            createdAt: FIXED_NOW,
            expiresAt: new Date(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS),
          },
        ],
      });
      const app = createRouteApp(fake.db);

      const replayRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(legacyBody),
      });

      expect(replayRes.status).toBe(201);
      expect(replayRes.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBe("true");
      expect(await replayRes.json()).toEqual(savedResponse);

      // 内容が異なる別リクエスト（例：["React"] のみ）は従来どおり 409 CONFLICT とする
      const diffRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify({ ...legacyBody, tags: ["React"] }),
      });
      expect(diffRes.status).toBe(409);
    });

    it("同一キー・同一内容の再送は 201・初回同一 PostResponse・Idempotency-Replayed: true を返し、作品・タグの新規登録処理を実行しない", async () => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);
      const key = "1324567890123456789";

      const firstRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });

      expect(firstRes.status).toBe(201);
      expect(firstRes.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
      const firstText = await firstRes.text();
      expect(firstText).not.toContain(AUTHOR_ID);
      expect(firstText).not.toContain(TEST_SECRET);
      const firstBody = postResponseSchema.parse(JSON.parse(firstText));

      const postsInsertsAfterFirst = fake.postsInsertCount;
      const tagsInsertsAfterFirst = fake.tagsInsertCount;
      const postTagsInsertsAfterFirst = fake.postTagsInsertCount;
      const idempotencyUpdatesAfterFirst = fake.idempotencyUpdateCount;

      // 正規化後同一となる再送（前後空白・重複タグ差を含む同一内容）
      const secondRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify({
          ...sampleRequestBody,
          title: "  LoGeek Gallery  ",
          tags: ["TypeScript", "Hono"],
        }),
      });

      expect(secondRes.status).toBe(201);
      expect(secondRes.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBe("true");
      const secondText = await secondRes.text();
      expect(secondText).not.toContain(AUTHOR_ID);
      expect(secondText).not.toContain(TEST_SECRET);
      const secondBody = postResponseSchema.parse(JSON.parse(secondText));

      expect(secondBody).toEqual(firstBody);
      expect(fake.postStore.size).toBe(1);
      // リプレイ時は作品・タグの新規登録および最終 UPDATE が一切実行されない
      expect(fake.postsInsertCount).toBe(postsInsertsAfterFirst);
      expect(fake.tagsInsertCount).toBe(tagsInsertsAfterFirst);
      expect(fake.postTagsInsertCount).toBe(postTagsInsertsAfterFirst);
      expect(fake.idempotencyUpdateCount).toBe(idempotencyUpdatesAfterFirst);
    });

    it("別の操作でも同じ本人の同一URLは409、別の作者・異なるURLは登録できる", async () => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);
      const url = "https://example.com/game?a=1&b=2#demo";
      const request = (body: typeof sampleRequestBody, key?: string) =>
        app.request("/api/posts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": TEST_SECRET,
            ...(key ? { [IDEMPOTENCY_KEY_HEADER]: key } : {}),
          },
          body: JSON.stringify(body),
        });

      const originalBody = { ...sampleRequestBody, url };
      const original = await request(originalBody, "duplicate-url-original-key");
      expect(original.status).toBe(201);
      const originalPost = postResponseSchema.parse(await original.json());

      const duplicate = await request(
        { ...originalBody, title: "別のタイトル" },
        "duplicate-url-other-key",
      );
      expect(duplicate.status).toBe(409);
      expect(apiErrorResponseSchema.parse(await duplicate.json()).error.code).toBe(
        "DUPLICATE_POST_URL",
      );
      expect(fake.idempotencyStore.has("duplicate-url-other-key")).toBe(false);
      expect((await request(originalBody)).status).toBe(409);

      const replay = await request(originalBody, "duplicate-url-original-key");
      expect(replay.status).toBe(201);
      expect(replay.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBe("true");
      expect(postResponseSchema.parse(await replay.json())).toEqual(originalPost);
      expect((await request({ ...originalBody, authorDiscordId: OTHER_AUTHOR_ID })).status).toBe(
        201,
      );
      expect(
        (await request({ ...originalBody, url: "https://example.com/game?b=2&a=1#demo" })).status,
      ).toBe(201);
      expect(fake.postStore.size).toBe(3);
      expect(fake.postStore.get(originalPost.id)?.title).toBe(originalPost.title);
    });

    it("Idempotency-Key 未指定時は既存 Node.js Bot 経路の後方互換を維持し、冪等性テーブルを使用しない", async () => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);

      const res1 = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      const res2 = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({ ...sampleRequestBody, url: "https://example.com/other" }),
      });

      expect(res1.status).toBe(201);
      expect(res2.status).toBe(201);
      expect(res1.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
      expect(res2.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();

      const body1 = postResponseSchema.parse(await res1.json());
      const body2 = postResponseSchema.parse(await res2.json());
      expect(body1.id).not.toBe(body2.id);
      expect(fake.postStore.size).toBe(2);
      expect(fake.idempotencyInsertCount).toBe(0);
      expect(fake.idempotencyStore.size).toBe(0);
    });

    it("URLの重複チェックを含む新規登録はキーの有無にかかわらず READ COMMITTED を明示する", async () => {
      const fake = createTransactionalFakeDb();
      const input = createPostInputSchema.parse(sampleRequestBody);

      // 1. キーあり初回・リプレイ: { isolationLevel: "read committed" } が明示指定される
      const first = await createPostWithIdempotency(input, fake.db, {
        idempotencyKey: "isolation-check-key",
        now: () => FIXED_NOW,
      });
      const replay = await createPostWithIdempotency(input, fake.db, {
        idempotencyKey: "isolation-check-key",
        now: () => FIXED_NOW,
      });
      expect(first.replayed).toBe(false);
      expect(replay.replayed).toBe(true);

      // 2. URLが異なるキーなしの新規登録2件は READ COMMITTED、削除の設定は変更しない。
      const noKeyViaWrapper = await createPostWithIdempotency(
        { ...input, url: "https://example.com/other" },
        fake.db,
      );
      const noKeyDirect = await createPost({ ...input, url: "https://example.com/third" }, fake.db);
      await deletePost(noKeyDirect.id, { authorDiscordId: AUTHOR_ID }, fake.db);

      expect(noKeyViaWrapper.replayed).toBe(false);
      expect(fake.transactionConfigs).toEqual([
        { isolationLevel: "read committed" },
        { isolationLevel: "read committed" },
        { isolationLevel: "read committed" },
        { isolationLevel: "read committed" },
        undefined,
      ]);
    });

    it("DI で deps.createPost のみを渡した構成では、Idempotency-Key 指定時に黙ってバイパスせず 500 で拒否し、キー未指定時のみ後方互換で動作する", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const legacyCreatePost = vi.fn(async () => ({
        id: "11111111-1111-4111-8111-000000000777",
        title: sampleRequestBody.title,
        url: sampleRequestBody.url,
        comment: sampleRequestBody.comment,
        status: sampleRequestBody.status,
        tags: ["TypeScript", "Hono"],
        ogpImageUrl: null,
        createdAt: FIXED_NOW.toISOString(),
        updatedAt: FIXED_NOW.toISOString(),
      }));

      const legacyApp = new Hono<BackendAppEnv>();
      legacyApp.onError(handleError);
      legacyApp.notFound(handleNotFound);
      legacyApp.route(
        "/api/posts",
        createPostsWriteRoutes({
          internalApiSecret: TEST_SECRET,
          createPost: legacyCreatePost,
        }),
      );

      // 有効な Idempotency-Key 付きリクエストは deps.createPost を呼ばずに 500 でフェイルクローズ
      const blockedRes = await legacyApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: "di-bypass-guard-key",
        },
        body: JSON.stringify(sampleRequestBody),
      });

      expect(blockedRes.status).toBe(500);
      expect(legacyCreatePost).not.toHaveBeenCalled();
      const blockedText = await blockedRes.text();
      expect(blockedText).not.toContain("Idempotency-Key");
      expect(blockedText).not.toContain(TEST_SECRET);
      expect(apiErrorResponseSchema.parse(JSON.parse(blockedText)).error.code).toBe(
        "INTERNAL_SERVER_ERROR",
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Idempotency-Key 未指定時は既存互換経路として動作する
      const allowedRes = await legacyApp.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify(sampleRequestBody),
      });

      expect(allowedRes.status).toBe(201);
      expect(allowedRes.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
      expect(legacyCreatePost).toHaveBeenCalledTimes(1);
    });
  });

  describe("異常系・競合・認証/入力検証バイパス防止", () => {
    it("同一キー・異なる内容（タイトル・タグ順序・authorDiscordId 差を含む）は 409 CONFLICT を返し新規登録しない", async () => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);
      const key = "conflict-key-001";

      const firstRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      expect(firstRes.status).toBe(201);

      const diffBodies = [
        { ...sampleRequestBody, title: "Different Title" },
        { ...sampleRequestBody, tags: ["Hono", "TypeScript"] },
        { ...sampleRequestBody, authorDiscordId: OTHER_AUTHOR_ID },
      ];

      for (const body of diffBodies) {
        const res = await app.request("/api/posts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": TEST_SECRET,
            [IDEMPOTENCY_KEY_HEADER]: key,
          },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(409);
        expect(res.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
        const rawText = await res.text();
        expect(rawText).not.toContain(AUTHOR_ID);
        expect(rawText).not.toContain(OTHER_AUTHOR_ID);
        expect(apiErrorResponseSchema.parse(JSON.parse(rawText)).error.code).toBe("CONFLICT");
      }

      expect(fake.postStore.size).toBe(1);
      expect(fake.postsInsertCount).toBe(1);
    });

    it("削除済み作品への同一キー再送は 409 CONFLICT とし、作品を復活させない", async () => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);
      const key = "deleted-post-key-001";

      const createRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      expect(createRes.status).toBe(201);
      const created = postResponseSchema.parse(await createRes.json());

      // 作品削除（ON DELETE SET NULL により post_idempotency_keys.postId が null になる）
      const deleteRes = await app.request(`/api/posts/${created.id}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
        },
        body: JSON.stringify({ authorDiscordId: AUTHOR_ID }),
      });
      expect(deleteRes.status).toBe(204);
      expect(fake.postStore.size).toBe(0);
      expect(fake.idempotencyStore.get(key)?.postId).toBeNull();

      // 削除後に同一キー・同一内容で再送 → 409、復活しない
      const replayRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      expect(replayRes.status).toBe(409);
      expect(replayRes.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
      expect(apiErrorResponseSchema.parse(await replayRes.json()).error.code).toBe("CONFLICT");
      expect(fake.postStore.size).toBe(0);
      expect(fake.postsInsertCount).toBe(1);
    });

    it.each([
      ["空文字", ""],
      ["空白のみ", "   "],
      ["内部空白", "key with space"],
      ["129 文字", "a".repeat(129)],
    ])("不正な Idempotency-Key ヘッダー（%s）は 400 BAD_REQUEST を返す", async (_label, key) => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);

      const res = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });

      expect(res.status).toBe(400);
      const parsed = apiErrorResponseSchema.parse(await res.json());
      expect(parsed.error.code).toBe("BAD_REQUEST");
      expect(parsed.error.details?.[IDEMPOTENCY_KEY_HEADER]).toBeDefined();
      expect(fake.transactionCount).toBe(0);
    });

    it("既存キーが登録済みでも認証や入力検証を省略してリプレイしない", async () => {
      const fake = createTransactionalFakeDb();
      const app = createRouteApp(fake.db);
      const key = "no-bypass-key-001";

      const firstRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      expect(firstRes.status).toBe(201);

      // 認証なし → 401
      const unauthRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      expect(unauthRes.status).toBe(401);

      // 不正シークレット → 403
      const forbiddenRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": "wrong-secret",
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });
      expect(forbiddenRes.status).toBe(403);

      // 入力不正 → 400（リプレイしない）
      const invalidInputRes = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify({
          ...sampleRequestBody,
          url: "javascript:alert(1)",
        }),
      });
      expect(invalidInputRes.status).toBe(400);
      expect(invalidInputRes.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
    });
  });

  describe("途中失敗ロールバック・破損保存応答・取得不能異常系", () => {
    it.each([
      ["作品登録失敗（例外）", { failOnPostInsert: true }],
      ["作品登録失敗（returning 空）", { emptyPostReturning: true }],
      ["タグマスタ登録失敗", { failOnTagsInsert: true }],
      ["post_tags 登録失敗", { failOnPostTagsInsert: true }],
      ["コミット前の初回応答 Zod 検証失敗", { corruptInsertedPostUrl: "javascript:alert(1)" }],
      ["最終 UPDATE 失敗（例外）", { failOnIdempotencyUpdate: true }],
      ["最終 UPDATE 不成立（0行更新）", { emptyIdempotencyUpdateReturning: true }],
    ] as const)(
      "キー予約後の%s時にトランザクション全体がロールバックされ、予約行・作品・タグが残らない",
      async (_label, dbOptions) => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const fake = createTransactionalFakeDb(dbOptions);
        const app = createRouteApp(fake.db);

        const res = await app.request("/api/posts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": TEST_SECRET,
            [IDEMPOTENCY_KEY_HEADER]: "rollback-key-001",
          },
          body: JSON.stringify(sampleRequestBody),
        });

        expect(res.status).toBe(500);
        const rawText = await res.text();
        expect(rawText).not.toContain(AUTHOR_ID);
        expect(rawText).not.toContain(TEST_SECRET);
        expect(apiErrorResponseSchema.parse(JSON.parse(rawText)).error.code).toBe(
          "INTERNAL_SERVER_ERROR",
        );

        expect(fake.transactionCount).toBe(1);
        expect(fake.rolledBackCount).toBe(1);
        expect(fake.idempotencyStore.size).toBe(0);
        expect(fake.postStore.size).toBe(0);
        expect(fake.tagStore.size).toBe(0);
        expect(fake.postTagStore).toHaveLength(0);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(AUTHOR_ID);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(TEST_SECRET);
      },
    );

    it("ON CONFLICT DO NOTHING 後に既存レコードを取得できない場合は汎用 500 とし、暗黙の新規登録へ移行しない", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const parsedInput = createPostInputSchema.parse(sampleRequestBody);
      const key = "vanished-key-001";
      const fake = createTransactionalFakeDb({
        missingExistingAfterConflict: true,
        initialIdempotencyRecords: [
          {
            key,
            requestHash: computeCreatePostRequestHash(parsedInput),
            postId: "11111111-1111-4111-8111-000000000099",
            responsePayload: null,
            createdAt: FIXED_NOW,
            expiresAt: new Date(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS),
          },
        ],
      });
      const app = createRouteApp(fake.db);

      const res = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify(sampleRequestBody),
      });

      expect(res.status).toBe(500);
      expect(apiErrorResponseSchema.parse(await res.json()).error.code).toBe(
        "INTERNAL_SERVER_ERROR",
      );
      expect(fake.postsInsertCount).toBe(0);
      expect(fake.postStore.size).toBe(0);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["post_id あり・response_payload が SQL NULL", "11111111-1111-4111-8111-000000000001", null],
      ["post_id NULL・response_payload も NULL（未完了行）", null, null],
      [
        "response_payload が非オブジェクト（配列）",
        "11111111-1111-4111-8111-000000000001",
        ["corrupted"],
      ],
      [
        "response_payload がスキーマ違反オブジェクト",
        "11111111-1111-4111-8111-000000000001",
        { id: "not-a-uuid", title: "broken" },
      ],
      [
        "response_payload.id と post_id が不一致",
        "11111111-1111-4111-8111-000000000001",
        {
          id: "99999999-9999-4999-8999-999999999999",
          title: "LoGeek Gallery",
          url: "https://example.com/logeek",
          comment: "ハッカソン作品です",
          status: "published",
          tags: ["TypeScript", "Hono"],
          ogpImageUrl: null,
          createdAt: FIXED_NOW.toISOString(),
          updatedAt: FIXED_NOW.toISOString(),
        } satisfies PostResponse,
      ],
      ["post_id NULL・response_payload が破損オブジェクト", null, { broken: true }],
    ] as const)(
      "破損した保存済み応答（%s）は汎用 500 を返し、新規登録および機密露出を行わない",
      async (_label, postId, corruptedPayload) => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const parsedInput = createPostInputSchema.parse(sampleRequestBody);
        const key = "corrupted-payload-key";
        const fake = createTransactionalFakeDb({
          initialIdempotencyRecords: [
            {
              key,
              requestHash: computeCreatePostRequestHash(parsedInput),
              postId,
              responsePayload: corruptedPayload,
              createdAt: FIXED_NOW,
              expiresAt: new Date(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS),
            },
          ],
        });
        const app = createRouteApp(fake.db);

        const res = await app.request("/api/posts", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": TEST_SECRET,
            [IDEMPOTENCY_KEY_HEADER]: key,
          },
          body: JSON.stringify(sampleRequestBody),
        });

        expect(res.status).toBe(500);
        expect(res.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull();
        const rawText = await res.text();
        expect(rawText).not.toContain(AUTHOR_ID);
        expect(rawText).not.toContain(TEST_SECRET);
        expect(rawText).not.toContain("corrupted");
        expect(apiErrorResponseSchema.parse(JSON.parse(rawText)).error.code).toBe(
          "INTERNAL_SERVER_ERROR",
        );

        expect(fake.postsInsertCount).toBe(0);
        expect(fake.postStore.size).toBe(0);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(AUTHOR_ID);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(TEST_SECRET);
      },
    );
  });

  describe("challengeId 指定時の旧仕様ハッシュ適用範囲制限（M-02）", () => {
    const CHALLENGE_A = "550e8400-e29b-41d4-a716-4466554400aa";
    const CHALLENGE_B = "550e8400-e29b-41d4-a716-4466554400bb";
    const storedPost: PostResponse = {
      id: "11111111-1111-4111-8111-000000000001",
      title: "LoGeek Gallery",
      url: "https://example.com/logeek",
      comment: "ハッカソン作品です",
      status: "published",
      tags: ["TypeScript", "Hono"],
      ogpImageUrl: null,
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
    };

    it("通常登録から挑戦紐付け登録への変更は 409 CONFLICT を返す", async () => {
      const normalInput = createPostInputSchema.parse({
        ...sampleRequestBody,
        status: "published",
      });
      const key = "normal-to-challenge-key";
      const fake = createTransactionalFakeDb({
        initialIdempotencyRecords: [
          {
            key,
            requestHash: computeCreatePostRequestHash(normalInput),
            postId: storedPost.id,
            responsePayload: storedPost,
            createdAt: FIXED_NOW,
            expiresAt: new Date(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS),
          },
        ],
      });
      const app = createRouteApp(fake.db);

      const res = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify({
          ...sampleRequestBody,
          status: "published",
          challengeId: CHALLENGE_A,
        }),
      });

      expect(res.status).toBe(409);
      expect(fake.postsInsertCount).toBe(0);
    });

    it("異なる challengeId を指定した再送は 409 CONFLICT を返す", async () => {
      const challengeInputA = createPostInputSchema.parse({
        ...sampleRequestBody,
        status: "published",
        challengeId: CHALLENGE_A,
      });
      const key = "different-challenge-key";
      const fake = createTransactionalFakeDb({
        initialIdempotencyRecords: [
          {
            key,
            requestHash: computeCreatePostRequestHash(challengeInputA),
            postId: storedPost.id,
            responsePayload: storedPost,
            createdAt: FIXED_NOW,
            expiresAt: new Date(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS),
          },
        ],
      });
      const app = createRouteApp(fake.db);

      const res = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify({
          ...sampleRequestBody,
          status: "published",
          challengeId: CHALLENGE_B,
        }),
      });

      expect(res.status).toBe(409);
      expect(fake.postsInsertCount).toBe(0);
    });

    it("同一 challengeId・同一内容の再送は既存結果を返す", async () => {
      const challengeInputA = createPostInputSchema.parse({
        ...sampleRequestBody,
        status: "published",
        challengeId: CHALLENGE_A,
      });
      const key = "same-challenge-key";
      const fake = createTransactionalFakeDb({
        initialIdempotencyRecords: [
          {
            key,
            requestHash: computeCreatePostRequestHash(challengeInputA),
            postId: storedPost.id,
            responsePayload: storedPost,
            createdAt: FIXED_NOW,
            expiresAt: new Date(FIXED_NOW.getTime() + IDEMPOTENCY_KEY_TTL_MS),
          },
        ],
      });
      const app = createRouteApp(fake.db);

      const res = await app.request("/api/posts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": TEST_SECRET,
          [IDEMPOTENCY_KEY_HEADER]: key,
        },
        body: JSON.stringify({
          ...sampleRequestBody,
          status: "published",
          challengeId: CHALLENGE_A,
        }),
      });

      expect(res.status).toBe(201);
      expect(res.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBe("true");
      expect(await res.json()).toEqual(storedPost);
      expect(fake.postsInsertCount).toBe(0);
    });
  });
});

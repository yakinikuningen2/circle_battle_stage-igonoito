import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import {
  buildAuthorPostsQuery,
  createPostReadService,
  type JoinedOwnedPostTagRow,
  type JoinedPostTagRow,
} from "../services/post-read-service";

const INTERNAL_SECRET = "test-internal-secret-15";
const POST_ID_A = "550e8400-e29b-41d4-a716-446655440010";
const POST_ID_B = "550e8400-e29b-41d4-a716-446655440020";
const AUTHOR_A = "111111111111111111";
const AUTHOR_B = "222222222222222222";
const TIMESTAMP = new Date("2026-12-14T00:00:00.000Z");

const ownedRows: JoinedOwnedPostTagRow[] = [
  {
    id: POST_ID_A,
    title: "自分の作品A",
    url: "https://example.com/post-a",
    comment: "WIP です",
    status: "wip",
    ogpImageUrl: null,
    authorDiscordId: AUTHOR_A,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    tagName: "Hono",
    tagSource: "auto",
  },
  {
    id: POST_ID_A,
    title: "自分の作品A",
    url: "https://example.com/post-a",
    comment: "WIP です",
    status: "wip",
    ogpImageUrl: null,
    authorDiscordId: AUTHOR_A,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    tagName: "TypeScript",
    tagSource: "manual",
  },
  {
    id: POST_ID_B,
    title: "他人の作品B",
    url: "https://example.com/post-b",
    comment: "公開中",
    status: "published",
    ogpImageUrl: null,
    authorDiscordId: AUTHOR_B,
    createdAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
    tagName: null,
    tagSource: null,
  },
];

const stripAuthor = (row: JoinedOwnedPostTagRow): JoinedPostTagRow => {
  const { authorDiscordId: _ignored, tagSource: _ignoredSource, ...publicRow } = row;
  return publicRow;
};

const createTestApp = () => {
  const readService = createPostReadService({
    findLatestPostRows: async () => ownedRows.map(stripAuthor),
    findAuthorPostRows: async (authorDiscordId: string) =>
      ownedRows.filter((row) => row.authorDiscordId === authorDiscordId).map(stripAuthor),
    findPostRowsById: async (postId: string) => ownedRows.filter((row) => row.id === postId),
  });

  return createApp({
    postReadService: readService,
    postsInternalRead: {
      authorPostReadService: readService,
      internalApiSecret: INTERNAL_SECRET,
    },
  });
};

describe("認証付き内部 API (/api/internal/posts/*)", () => {
  it("認証トークンなし・不正トークンは 401 / 403 で拒否する", async () => {
    const app = createTestApp();

    const noAuthMine = await app.request("/api/internal/posts/mine", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });
    expect(noAuthMine.status).toBe(401);

    const wrongAuthMine = await app.request("/api/internal/posts/mine", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": "wrong-secret",
      },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });
    expect(wrongAuthMine.status).toBe(403);

    const noAuthOwned = await app.request(`/api/internal/posts/${POST_ID_A}/owned`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });
    expect(noAuthOwned.status).toBe(401);
  });

  it("POST /api/internal/posts/mine は本人の作品だけを返し authorDiscordId を露出しない", async () => {
    const app = createTestApp();

    const res = await app.request("/api/internal/posts/mine", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": INTERNAL_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { posts: Array<Record<string, unknown>> };
    expect(body.posts).toHaveLength(1);
    expect(body.posts[0]).toMatchObject({
      id: POST_ID_A,
      title: "自分の作品A",
      tags: ["Hono", "TypeScript"],
    });
    expect(JSON.stringify(body)).not.toContain(AUTHOR_A);
    expect(JSON.stringify(body)).not.toContain("authorDiscordId");

    // 投稿0件のユーザーは空配列を返す
    const emptyRes = await app.request("/api/internal/posts/mine", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": INTERNAL_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: "999999999999999999" }),
    });
    expect(emptyRes.status).toBe(200);
    await expect(emptyRes.json()).resolves.toEqual({ posts: [], hasMore: false });
  });

  it("buildAuthorPostsQuery は LEFT JOIN 前のサブクエリで作品単位の LIMIT (limit+1) を適用し、hasMore を正しく判定する", async () => {
    const db = drizzle.mock();
    const { sql, params } = buildAuthorPostsQuery(db, AUTHOR_A, 25).toSQL();
    // posts サブクエリ内に limit が含まれ、その外側から post_tags を LEFT JOIN する構造を検証
    expect(sql).toMatch(
      /from \(select .* from "posts" where .* order by .* limit \$2\) "author_posts" left join "post_tags"/i,
    );
    expect(params).toEqual([AUTHOR_A, 26]);

    // 26件返却時は 25件 + hasMore: true に収める
    const manyRows: JoinedPostTagRow[] = Array.from({ length: 26 }, (_, i) => ({
      id: `550e8400-e29b-41d4-a716-${String(i + 1).padStart(12, "0")}`,
      title: `作品 ${i + 1}`,
      url: `https://example.com/posts/${i + 1}`,
      comment: "",
      status: "wip",
      ogpImageUrl: null,
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      tagName: "TypeScript",
    }));
    const service = createPostReadService({
      findLatestPostRows: async () => [],
      findAuthorPostRows: async (_authorId, limit) => {
        expect(limit).toBe(25);
        return manyRows;
      },
    });
    const list = await service.listPostsByAuthor(AUTHOR_A);
    expect(list.posts).toHaveLength(25);
    expect(list.hasMore).toBe(true);
  });

  it("POST /api/internal/posts/:id/owned は所有者を再検証し、manualTags に手動タグのみを返し他人の作品を拒否する", async () => {
    const app = createTestApp();

    const ownRes = await app.request(`/api/internal/posts/${POST_ID_A.toUpperCase()}/owned`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": INTERNAL_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });
    expect(ownRes.status).toBe(200);
    const ownBody = (await ownRes.json()) as Record<string, unknown>;
    expect(ownBody.id).toBe(POST_ID_A);
    expect(ownBody.tags).toEqual(["Hono", "TypeScript"]);
    expect(ownBody.manualTags).toEqual(["TypeScript"]);
    expect("authorDiscordId" in ownBody).toBe(false);

    // 他人の作品IDを指定した場合は 403
    const otherRes = await app.request(`/api/internal/posts/${POST_ID_B}/owned`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": INTERNAL_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });
    expect(otherRes.status).toBe(403);

    // 存在しない作品IDは 404
    const missingRes = await app.request(
      "/api/internal/posts/550e8400-e29b-41d4-a716-446655449999/owned",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Internal-Secret": INTERNAL_SECRET,
        },
        body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
      },
    );
    expect(missingRes.status).toBe(404);

    // 不正 UUID や空の authorDiscordId は 400
    const badIdRes = await app.request("/api/internal/posts/not-a-uuid/owned", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": INTERNAL_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: AUTHOR_A }),
    });
    expect(badIdRes.status).toBe(400);

    const badBodyRes = await app.request("/api/internal/posts/mine", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": INTERNAL_SECRET,
      },
      body: JSON.stringify({ authorDiscordId: "   " }),
    });
    expect(badBodyRes.status).toBe(400);
  });

  it("公開 GET /api/posts には引き続き authorDiscordId が含まれない", async () => {
    const app = createTestApp();
    const res = await app.request("/api/posts");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("authorDiscordId");
    expect(text).not.toContain(AUTHOR_A);
    expect(text).not.toContain(AUTHOR_B);
  });
});

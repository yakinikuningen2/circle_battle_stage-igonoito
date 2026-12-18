import { apiErrorResponseSchema } from "@logeek/shared";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { DbRunner } from "../db/client";
import { createWorkerApp } from "../worker";

const id = "550e8400-e29b-41d4-a716-446655440002";
const date = "2026-12-08T10:00:00.000Z";
const row = (tag: string | null, team: string | null = null) => [
  id,
  null,
  team,
  "作品",
  "https://example.com/work",
  "説明",
  "wip",
  null,
  date,
  date,
  tag,
];

const setup = () => {
  // pg の入出力だけを置き換え、Drizzle の SQL 生成・行変換も検証する。
  const query = vi.fn();
  const db = drizzle({ query } as unknown as Pool);
  const run: DbRunner = (fn) => fn(db);
  const resolveDbRunner = vi.fn(() => run);
  return { query, resolveDbRunner, app: createApp({ resolveDbRunner }) };
};

describe("GET /api/posts/:id", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("大文字 UUID を正規化し、対象 ID に絞った単一クエリで一覧と同じ公開情報を返す", async () => {
    const { query, app } = setup();
    query.mockResolvedValue({ rows: [row("Hono"), row("Next.js")] });
    const res = await app.request("/api/posts/" + id.toUpperCase());
    expect(res.status).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
    const [config, params] = query.mock.calls[0]!;
    expect(config.text).toContain('where "posts"."id" = $1');
    expect(params).toEqual([id]);
    expect(config.text).toContain('left join "authors"');
    expect(config.text).toContain('left join "post_tags"');
    expect(config.text).toContain('left join "tags"');
    const selectClause = config.text.split(" from ")[0] ?? config.text;
    expect(selectClause).not.toMatch(/author_discord_id|source|limit/i);
    expect(config.text).not.toMatch(/source|limit/i);
    const post = await res.json();
    expect(post).toEqual({
      id,
      title: "作品",
      url: "https://example.com/work",
      comment: "説明",
      status: "wip",
      tags: ["Hono", "Next.js"],
      ogpImageUrl: null,
      createdAt: date,
      updatedAt: date,
    });
    const list = await app.request("/api/posts");
    expect(await list.json()).toEqual({ posts: [post] });
  });

  it("returns public team credit in detail and list without changing the owner model", async () => {
    const { query, app } = setup();
    const team = { name: "制作班", members: ["春", "秋"] };
    query.mockResolvedValue({ rows: [row(null, JSON.stringify(team))] });
    const detail = await app.request("/api/posts/" + id);
    expect(detail.status).toBe(200);
    const post = await detail.json();
    expect(post).toMatchObject({ team });
    expect(post).not.toHaveProperty("authorDiscordId");
    expect(await (await app.request("/api/posts")).json()).toEqual({ posts: [post] });
  });

  it("既存データのURLの認証情報を公開詳細・一覧のどちらにも含めない", async () => {
    const { query, app } = setup();
    const url = new URL("https://example.test/legacy?q=keep#part");
    url.username = "fixture-user";
    url.password = "fixture-password";
    const stored = row(null);
    stored[4] = url.href;
    query.mockResolvedValue({ rows: [stored] });

    const res = await app.request("/api/posts/" + id);
    expect(res.status).toBe(200);
    const post = await res.json();
    expect(post).toMatchObject({ id, url: "https://example.test/legacy?q=keep#part" });
    const list = await app.request("/api/posts");
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ posts: [post] });
    expect(stored[4]).toBe(url.href);
  });

  it("Workers の DbRunner でタグなし作品を取得し、削除後は 404 を返す", async () => {
    const { query, resolveDbRunner } = setup();
    const app = createWorkerApp({ deps: { resolveDbRunner } });
    query.mockResolvedValueOnce({ rows: [row(null)] }).mockResolvedValueOnce({ rows: [] });
    const path = "/api/posts/" + id;
    const first = await app.request(path);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ id, tags: [] });
    const deleted = await app.request(path);
    expect(deleted.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await deleted.json()).error.code).toBe("NOT_FOUND");
  });

  it("存在しない UUID は 404", async () => {
    const { query, app } = setup();
    query.mockResolvedValue({ rows: [] });
    const res = await app.request("/api/posts/" + id);
    expect(res.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await res.json()).error.code).toBe("NOT_FOUND");
  });

  it("不正な UUID は DB 接続前に 400", async () => {
    const { resolveDbRunner, app } = setup();
    const res = await app.request("/api/posts/invalid");
    expect(res.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await res.json()).error.code).toBe("BAD_REQUEST");
    expect(resolveDbRunner).not.toHaveBeenCalled();
  });

  it("DB 障害と不正な DB 応答は詳細を漏らさず 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { query, app } = setup();
    query
      .mockRejectedValueOnce(new Error("db-failure"))
      .mockResolvedValueOnce({ rows: [["invalid", ...row(null).slice(1)]] });
    for (let i = 0; i < 2; i++) {
      const res = await app.request("/api/posts/" + id);
      expect(res.status).toBe(500);
      const raw = await res.text();
      expect(raw).not.toContain("db-failure");
      expect(apiErrorResponseSchema.parse(JSON.parse(raw)).error.code).toBe(
        "INTERNAL_SERVER_ERROR",
      );
    }
  });
});

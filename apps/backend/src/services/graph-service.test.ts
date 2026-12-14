import type { GraphPost } from "@logeek/shared";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { createDbClient } from "../db/client";
import {
  buildGraphPostsQuery,
  createGraphService,
  selectGraphPosts,
  type GraphRepository,
  type JoinedGraphPostRow,
} from "./graph-service";

const createMockGraphPost = (index: number): GraphPost => {
  const timestamp = new Date(Date.UTC(2026, 11, 1, 0, index, 0)).toISOString();
  return {
    id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`,
    title: `作品 ${index}`,
    url: `https://example.com/works/${index}`,
    status: index % 2 === 0 ? "published" : "wip",
    tags: ["TypeScript"],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
};

const createMockJoinedRow = (
  index: number,
  tagName: string | null = "Hono",
): JoinedGraphPostRow => {
  const timestamp = new Date(Date.UTC(2026, 11, 1, 0, index, 0));
  return {
    id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`,
    title: `作品 ${index}`,
    url: `https://example.com/works/${index}`,
    status: index % 2 === 0 ? "published" : "wip",
    createdAt: timestamp,
    updatedAt: timestamp,
    tagName,
  };
};

describe("buildGraphPostsQuery", () => {
  it("最新50件と過去作ランダム50件のCTE・LEFT JOINを生成し、不要・内部カラムを含めない", async () => {
    const { db, pool } = createDbClient("postgresql://dummy:dummy@localhost:5432/dummy");
    try {
      const { sql, params } = buildGraphPostsQuery(db).toSQL();
      const normalizedSql = sql.toLowerCase();

      expect(params).toEqual([50, 50]);
      expect(normalizedSql).toContain('with "latest_posts" as');
      expect(normalizedSql).toContain('"older_random_posts" as');
      expect(normalizedSql).toContain('"selected_posts" as');
      expect(normalizedSql).toContain("selection_bucket");
      expect(normalizedSql).toContain("updated_at");
      expect(normalizedSql).toContain("not in");
      expect(normalizedSql).toContain("order by random()");
      expect(normalizedSql).toContain("union all");
      expect(normalizedSql).toContain('left join "post_tags"');
      expect(normalizedSql).toContain('left join "tags"');
      expect(normalizedSql).not.toContain("author_discord_id");
      expect(normalizedSql).not.toContain("ogp_image_url");
      expect(normalizedSql).not.toContain("comment");
    } finally {
      await pool.end();
    }
  });
});

describe("selectGraphPosts", () => {
  it("50件未満のデータでは全件を重複なく新しい順で返す", () => {
    const posts = Array.from({ length: 30 }, (_, index) => createMockGraphPost(index + 1));

    const result = selectGraphPosts(posts);

    expect(result).toHaveLength(30);
    expect(new Set(result.map((post) => post.id)).size).toBe(30);
    expect(result[0]?.title).toBe("作品 30");
    expect(result[29]?.title).toBe("作品 1");
  });

  it("51〜100件のデータでは最新50件と残り全件（重複なし）を返す", () => {
    const posts = Array.from({ length: 80 }, (_, index) => createMockGraphPost(index + 1));

    const result = selectGraphPosts(posts, { randomFn: () => 0.25 });

    expect(result).toHaveLength(80);
    expect(new Set(result.map((post) => post.id)).size).toBe(80);
    expect(result.slice(0, 50).map((post) => post.title)).toEqual(
      Array.from({ length: 50 }, (_, index) => `作品 ${80 - index}`),
    );
  });

  it("100件超のデータでは最新50件＋過去作から重複なしランダム50件の計100件を返す", () => {
    const posts = Array.from({ length: 150 }, (_, index) => createMockGraphPost(index + 1));

    let step = 0;
    const deterministicRandomA = () => {
      step = (step + 0.37) % 1;
      return step;
    };
    const resultA = selectGraphPosts(posts, { randomFn: deterministicRandomA });
    const resultB = selectGraphPosts(posts, { randomFn: () => 0 });

    expect(resultA).toHaveLength(100);
    expect(new Set(resultA.map((post) => post.id)).size).toBe(100);

    const expectedLatestIds = Array.from(
      { length: 50 },
      (_, index) => createMockGraphPost(150 - index).id,
    );
    expect(resultA.slice(0, 50).map((post) => post.id)).toEqual(expectedLatestIds);

    const olderIdsA = resultA.slice(50).map((post) => post.id);
    const olderIdsB = resultB.slice(50).map((post) => post.id);
    expect(olderIdsA).toHaveLength(50);
    expect(olderIdsA.every((id) => !expectedLatestIds.includes(id))).toBe(true);
    expect(olderIdsA).not.toEqual(olderIdsB);
  });

  it("同一ミリ秒でマイクロ秒精度の ISO 日時が異なる場合も最新順を逆転させない", () => {
    const newerLowerId: GraphPost = {
      ...createMockGraphPost(1),
      createdAt: "2026-12-10T10:00:00.000900Z",
      updatedAt: "2026-12-10T10:00:00.000900Z",
    };
    const olderHigherId: GraphPost = {
      ...createMockGraphPost(2),
      createdAt: "2026-12-10T10:00:00.000100Z",
      updatedAt: "2026-12-10T10:00:00.000100Z",
    };

    const result = selectGraphPosts([olderHigherId, newerLowerId]);

    expect(result.map((post) => post.id)).toEqual([newerLowerId.id, olderHigherId.id]);
  });
});

describe("graphService", () => {
  it("作品が0件の場合は空配列を返す", async () => {
    const repository: GraphRepository = {
      findGraphPostRows: vi.fn().mockResolvedValue([]),
    };

    const service = createGraphService(repository);
    const result = await service.getGraph();

    expect(result).toEqual({ posts: [] });
  });

  it("複数タグとタグなし行を集約し、軽量項目のみ返却して内部項目を含めない", async () => {
    const postId = "550e8400-e29b-41d4-a716-446655440001";
    const rows = [
      {
        id: postId,
        title: "グラフ対象作品",
        url: "https://example.com/graph-app",
        status: "published" as const,
        createdAt: new Date("2026-12-10T10:00:00.000Z"),
        updatedAt: new Date("2026-12-10T10:05:00.000Z"),
        authorDiscordId: "123456789012345678",
        comment: "表示されないコメント",
        ogpImageUrl: "https://example.com/ogp.png",
        tagName: "React",
      },
      {
        id: postId,
        title: "グラフ対象作品",
        url: "https://example.com/graph-app",
        status: "published" as const,
        createdAt: new Date("2026-12-10T10:00:00.000Z"),
        updatedAt: new Date("2026-12-10T10:05:00.000Z"),
        tagName: "React",
      },
      {
        id: postId,
        title: "グラフ対象作品",
        url: "https://example.com/graph-app",
        status: "published" as const,
        createdAt: new Date("2026-12-10T10:00:00.000Z"),
        updatedAt: new Date("2026-12-10T10:05:00.000Z"),
        tagName: "TypeScript",
      },
      createMockJoinedRow(2, null),
    ];

    const repository: GraphRepository = {
      findGraphPostRows: vi.fn().mockResolvedValue(rows),
    };

    const service = createGraphService(repository);
    const result = await service.getGraph();

    expect(result).toEqual({
      posts: [
        {
          id: postId,
          title: "グラフ対象作品",
          url: "https://example.com/graph-app",
          status: "published",
          tags: ["React", "TypeScript"],
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:05:00.000Z",
        },
        {
          id: "550e8400-e29b-41d4-a716-000000000002",
          title: "作品 2",
          url: "https://example.com/works/2",
          status: "published",
          tags: [],
          createdAt: "2026-12-01T00:02:00.000Z",
          updatedAt: "2026-12-01T00:02:00.000Z",
        },
      ],
    });
    const firstPost = result.posts[0] as Record<string, unknown>;
    expect("authorDiscordId" in firstPost).toBe(false);
    expect("comment" in firstPost).toBe(false);
    expect("ogpImageUrl" in firstPost).toBe(false);
  });

  it("100件超の行が返った場合も最大100件（最新50件＋ランダム50件）へ絞り込む", async () => {
    const rows = Array.from({ length: 120 }, (_, index) => createMockJoinedRow(index + 1));
    const repository: GraphRepository = {
      findGraphPostRows: vi.fn().mockResolvedValue(rows),
    };

    const service = createGraphService(repository, { randomFn: () => 0.5 });
    const result = await service.getGraph();

    expect(result.posts).toHaveLength(100);
    expect(new Set(result.posts.map((post) => post.id)).size).toBe(100);
    expect(result.posts[0]?.title).toBe("作品 120");
    expect(result.posts[49]?.title).toBe("作品 71");
  });

  it("SQL CTE（selectionBucket 付き）から同一ミリ秒の行が返った場合、Date 丸めで再ソートせず SQL の最新順を保持する", async () => {
    const sameMillisecond = new Date("2026-12-10T10:00:00.000Z");
    // 最新50件は小さい ID 側（マイクロ秒が大きい）が先頭、過去作50件は大きい ID 側として SQL が返した順序を模擬
    const latestRows: JoinedGraphPostRow[] = Array.from({ length: 50 }, (_, index) => ({
      id: `550e8400-e29b-41d4-a716-${String(index + 1).padStart(12, "0")}`,
      title: `最新 ${index + 1}`,
      url: `https://example.com/latest/${index + 1}`,
      status: "published",
      createdAt: sameMillisecond,
      updatedAt: sameMillisecond,
      tagName: "TypeScript",
      selectionBucket: 0,
    }));
    const olderRows: JoinedGraphPostRow[] = Array.from({ length: 50 }, (_, index) => ({
      id: `550e8400-e29b-41d4-a716-${String(index + 51).padStart(12, "0")}`,
      title: `過去 ${index + 51}`,
      url: `https://example.com/older/${index + 51}`,
      status: "wip",
      createdAt: sameMillisecond,
      updatedAt: sameMillisecond,
      tagName: "Hono",
      selectionBucket: 1,
    }));

    const repository: GraphRepository = {
      findGraphPostRows: vi.fn().mockResolvedValue([...latestRows, ...olderRows]),
    };

    const service = createGraphService(repository);
    const result = await service.getGraph();

    expect(result.posts).toHaveLength(100);
    expect(result.posts[0]?.id).toBe("550e8400-e29b-41d4-a716-000000000001");
    expect(result.posts[49]?.id).toBe("550e8400-e29b-41d4-a716-000000000050");
    expect(result.posts[50]?.id).toBe("550e8400-e29b-41d4-a716-000000000051");
  });

  it("DB データが公開スキーマに適合しない場合は ZodError を投げる", async () => {
    const repository: GraphRepository = {
      findGraphPostRows: vi.fn().mockResolvedValue([
        {
          id: "550e8400-e29b-41d4-a716-446655440001",
          title: "不正URL作品",
          url: "javascript:alert(1)",
          status: "wip" as const,
          createdAt: new Date("2026-12-10T10:00:00.000Z"),
          updatedAt: new Date("2026-12-10T10:00:00.000Z"),
          tagName: null,
        },
      ]),
    };

    const service = createGraphService(repository);
    await expect(service.getGraph()).rejects.toBeInstanceOf(ZodError);
  });
});

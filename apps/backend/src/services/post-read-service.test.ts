import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { createDbClient } from "../db/client";
import {
  buildLatestPostsQuery,
  buildLatestPostsWithAuthorsQuery,
  createPostReadService,
  type PostReadRepository,
} from "./post-read-service";

describe("buildLatestPostsQuery", () => {
  it("LEFT JOIN と新しい順（created_at DESC, id DESC）の SQL を生成し、author_discord_id を含めない", async () => {
    const { db, pool } = createDbClient("postgresql://dummy:dummy@localhost:5432/dummy");
    try {
      const { sql, params } = buildLatestPostsQuery(db).toSQL();
      const normalizedSql = sql.toLowerCase();

      expect(params).toEqual([]);
      expect(normalizedSql).toContain('left join "post_tags"');
      expect(normalizedSql).toContain('left join "tags"');
      expect(normalizedSql).toContain(
        'order by "posts"."created_at" desc, "posts"."id" desc, "tags"."name" asc',
      );
      expect(normalizedSql).not.toContain("author_discord_id");
    } finally {
      await pool.end();
    }
  });
});

describe("buildLatestPostsWithAuthorsQuery", () => {
  it("authors 結合時も prompt 列を取得し、author_discord_id を公開 SELECT に含めない", async () => {
    const { db, pool } = createDbClient("postgresql://dummy:dummy@localhost:5432/dummy");
    try {
      const { sql, params } = buildLatestPostsWithAuthorsQuery(db).toSQL();
      const normalizedSql = sql.toLowerCase();

      expect(params).toEqual([]);
      const selectClause = normalizedSql.split(" from ")[0] ?? "";
      expect(selectClause).toContain('"posts"."prompt"');
      expect(normalizedSql).toContain('left join "authors"');
      expect(selectClause).not.toContain("author_discord_id");
    } finally {
      await pool.end();
    }
  });
});

describe("postReadService", () => {
  it("作品が0件の場合は空配列を返す", async () => {
    const repository: PostReadRepository = {
      findLatestPostRows: vi.fn().mockResolvedValue([]),
    };

    const service = createPostReadService(repository);
    const result = await service.listPosts();

    expect(result).toEqual({ posts: [] });
  });

  it("LEFT JOIN の複数行（タグ複数・タグなし含む）を作品ごとに集約し、順序保持と内部フィールド除外を行う", async () => {
    const postIdNewer = "550e8400-e29b-41d4-a716-446655440001";
    const postIdMiddle = "550e8400-e29b-41d4-a716-446655440002";
    const postIdOlder = "550e8400-e29b-41d4-a716-446655440003";

    const joinedRows = [
      {
        id: postIdNewer,
        title: "最新作品",
        url: "https://example.com/new",
        comment: "開発中です",
        status: "wip" as const,
        ogpImageUrl: null,
        authorDiscordId: "123456789012345678",
        createdAt: new Date("2026-12-08T10:00:00.000Z"),
        updatedAt: new Date("2026-12-08T10:00:00.000Z"),
        tagName: "Hono",
      },
      {
        id: postIdNewer,
        title: "最新作品",
        url: "https://example.com/new",
        comment: "開発中です",
        status: "wip" as const,
        ogpImageUrl: null,
        authorDiscordId: "123456789012345678",
        createdAt: new Date("2026-12-08T10:00:00.000Z"),
        updatedAt: new Date("2026-12-08T10:00:00.000Z"),
        tagName: "Hono",
      },
      {
        id: postIdNewer,
        title: "最新作品",
        url: "https://example.com/new",
        comment: "開発中です",
        status: "wip" as const,
        ogpImageUrl: null,
        authorDiscordId: "123456789012345678",
        createdAt: new Date("2026-12-08T10:00:00.000Z"),
        updatedAt: new Date("2026-12-08T10:00:00.000Z"),
        tagName: "TypeScript",
      },
      {
        id: postIdMiddle,
        title: "タグなし作品",
        url: "https://example.com/middle",
        comment: "",
        status: "wip" as const,
        ogpImageUrl: null,
        createdAt: new Date("2026-12-07T15:00:00.000Z"),
        updatedAt: new Date("2026-12-07T15:00:00.000Z"),
        tagName: null,
      },
      {
        id: postIdOlder,
        title: "過去作品",
        url: "https://github.com/logeek/app",
        comment: "公開しました",
        status: "published" as const,
        ogpImageUrl: "https://example.com/ogp.png",
        createdAt: new Date("2026-12-07T10:00:00.000Z"),
        updatedAt: new Date("2026-12-07T12:00:00.000Z"),
        tagName: "React",
      },
    ];

    const repository: PostReadRepository = {
      findLatestPostRows: vi.fn().mockResolvedValue(joinedRows),
    };

    const service = createPostReadService(repository);
    const result = await service.listPosts();

    expect(result).toEqual({
      posts: [
        {
          id: postIdNewer,
          title: "最新作品",
          url: "https://example.com/new",
          comment: "開発中です",
          status: "wip",
          tags: ["Hono", "TypeScript"],
          ogpImageUrl: null,
          createdAt: "2026-12-08T10:00:00.000Z",
          updatedAt: "2026-12-08T10:00:00.000Z",
        },
        {
          id: postIdMiddle,
          title: "タグなし作品",
          url: "https://example.com/middle",
          comment: "",
          status: "wip",
          tags: [],
          ogpImageUrl: null,
          createdAt: "2026-12-07T15:00:00.000Z",
          updatedAt: "2026-12-07T15:00:00.000Z",
        },
        {
          id: postIdOlder,
          title: "過去作品",
          url: "https://github.com/logeek/app",
          comment: "公開しました",
          status: "published",
          tags: ["React"],
          ogpImageUrl: "https://example.com/ogp.png",
          createdAt: "2026-12-07T10:00:00.000Z",
          updatedAt: "2026-12-07T12:00:00.000Z",
        },
      ],
    });
    expect("authorDiscordId" in (result.posts[0] ?? {})).toBe(false);
  });

  it("DB データが公開スキーマに適合しない場合は ZodError を投げる", async () => {
    const repository: PostReadRepository = {
      findLatestPostRows: vi.fn().mockResolvedValue([
        {
          id: "550e8400-e29b-41d4-a716-446655440001",
          title: "不正URL作品",
          url: "javascript:alert(1)",
          comment: "",
          status: "wip" as const,
          ogpImageUrl: null,
          createdAt: new Date("2026-12-08T10:00:00.000Z"),
          updatedAt: new Date("2026-12-08T10:00:00.000Z"),
          tagName: null,
        },
      ]),
    };

    const service = createPostReadService(repository);
    await expect(service.listPosts()).rejects.toBeInstanceOf(ZodError);
  });

  it("authors テーブル由来の公開プロフィール（displayName / githubUrl / xUrl）を付与し、未登録は省略・42501時はフォールバックする", async () => {
    const postWithAuthor = "550e8400-e29b-41d4-a716-446655440011";
    const postWithoutProfile = "550e8400-e29b-41d4-a716-446655440012";

    const service = createPostReadService({
      findLatestPostRows: vi.fn().mockResolvedValue([
        {
          id: postWithAuthor,
          title: "プロフィール連携作品",
          url: "https://example.com/with-author",
          comment: "作者情報あり",
          status: "published" as const,
          ogpImageUrl: null,
          createdAt: new Date("2026-12-15T10:00:00.000Z"),
          updatedAt: new Date("2026-12-15T10:00:00.000Z"),
          tagName: "TypeScript",
          authorDisplayName: "Kento",
          authorGithubUsername: "kento-dev",
          authorXUsername: "kento_x",
        },
        {
          id: postWithoutProfile,
          title: "未登録作者作品",
          url: "https://example.com/no-profile",
          comment: "",
          status: "wip" as const,
          ogpImageUrl: null,
          createdAt: new Date("2026-12-15T09:00:00.000Z"),
          updatedAt: new Date("2026-12-15T09:00:00.000Z"),
          tagName: null,
          authorDisplayName: null,
          authorGithubUsername: null,
          authorXUsername: null,
        },
      ]),
    });

    const result = await service.listPosts();
    expect(result.posts).toEqual([
      {
        id: postWithAuthor,
        title: "プロフィール連携作品",
        url: "https://example.com/with-author",
        comment: "作者情報あり",
        status: "published",
        tags: ["TypeScript"],
        ogpImageUrl: null,
        author: {
          displayName: "Kento",
          githubUrl: "https://github.com/kento-dev",
          xUrl: "https://x.com/kento_x",
        },
        createdAt: "2026-12-15T10:00:00.000Z",
        updatedAt: "2026-12-15T10:00:00.000Z",
      },
      {
        id: postWithoutProfile,
        title: "未登録作者作品",
        url: "https://example.com/no-profile",
        comment: "",
        status: "wip",
        tags: [],
        ogpImageUrl: null,
        createdAt: "2026-12-15T09:00:00.000Z",
        updatedAt: "2026-12-15T09:00:00.000Z",
      },
    ]);
  });
});

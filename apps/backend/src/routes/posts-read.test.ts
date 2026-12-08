import { apiErrorResponseSchema, postsListResponseSchema } from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError, z } from "zod";
import { createApp } from "../app";
import { createPostReadService, type PostReadService } from "../services/post-read-service";

describe("GET /api/posts", () => {
  const originalCorsOrigin = process.env.CORS_ORIGIN;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCorsOrigin === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = originalCorsOrigin;
    }
  });

  it("200 と新しい順の作品一覧 JSON・CORS ヘッダーを返す", async () => {
    process.env.CORS_ORIGIN = "http://localhost:3000";
    const postReadService = createPostReadService({
      findLatestPostRows: vi.fn().mockResolvedValue([
        {
          id: "550e8400-e29b-41d4-a716-446655440002",
          title: "新作ギャラリー",
          url: "https://example.com/new",
          comment: "もくもく会で作成中",
          status: "wip",
          ogpImageUrl: null,
          createdAt: new Date("2026-12-08T10:00:00.000Z"),
          updatedAt: new Date("2026-12-08T10:00:00.000Z"),
          tagName: "Hono",
        },
        {
          id: "550e8400-e29b-41d4-a716-446655440002",
          title: "新作ギャラリー",
          url: "https://example.com/new",
          comment: "もくもく会で作成中",
          status: "wip",
          ogpImageUrl: null,
          createdAt: new Date("2026-12-08T10:00:00.000Z"),
          updatedAt: new Date("2026-12-08T10:00:00.000Z"),
          tagName: "Next.js",
        },
        {
          id: "550e8400-e29b-41d4-a716-446655440001",
          title: "過去作ツール",
          url: "https://example.com/old",
          comment: "公開済み",
          status: "published",
          ogpImageUrl: "https://example.com/ogp.png",
          createdAt: new Date("2026-12-07T10:00:00.000Z"),
          updatedAt: new Date("2026-12-07T12:00:00.000Z"),
          tagName: null,
        },
      ]),
    });
    const testApp = createApp({ postReadService });

    const res = await testApp.request("/api/posts", {
      headers: { Origin: "http://localhost:3000" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
    const parsed = postsListResponseSchema.parse(await res.json());
    expect(parsed.posts).toHaveLength(2);
    expect(parsed.posts[0]?.title).toBe("新作ギャラリー");
    expect(parsed.posts[0]?.tags).toEqual(["Hono", "Next.js"]);
    expect(parsed.posts[1]?.title).toBe("過去作ツール");
    expect(parsed.posts[1]?.tags).toEqual([]);
  });

  it("0件時は 200 と空配列を返す", async () => {
    const postReadService: PostReadService = {
      listPosts: vi.fn().mockResolvedValue({ posts: [] }),
    };
    const testApp = createApp({ postReadService });

    const res = await testApp.request("/api/posts");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ posts: [] });
  });

  it("DB 取得失敗時は内部情報を露出せず 500 INTERNAL_SERVER_ERROR を返す", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const postReadService: PostReadService = {
      listPosts: vi.fn().mockRejectedValue(new Error("postgres://secret:pass@db:5432/app failed")),
    };
    const testApp = createApp({ postReadService });

    const res = await testApp.request("/api/posts");

    expect(res.status).toBe(500);
    const rawText = await res.text();
    expect(rawText).not.toContain("postgres://");
    const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("postgres://");
  });

  it("DB 応答データの Zod 検証失敗時は 500 INTERNAL_SERVER_ERROR を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const postReadService: PostReadService = {
      listPosts: vi.fn().mockImplementation(async () => {
        try {
          z.object({ id: z.string().uuid() }).parse({ id: "invalid-uuid" });
        } catch (err) {
          if (err instanceof ZodError) {
            throw err;
          }
        }
        return { posts: [] };
      }),
    };
    const testApp = createApp({ postReadService });

    const res = await testApp.request("/api/posts");

    expect(res.status).toBe(500);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
  });
});

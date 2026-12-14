import { apiErrorResponseSchema, graphResponseSchema } from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError, z } from "zod";
import { createApp } from "../app";
import * as dbClientModule from "../db/client";
import * as graphServiceModule from "../services/graph-service";
import { createGraphService, type GraphService } from "../services/graph-service";
import { createWorkerApp } from "../worker";

describe("GET /api/graph", () => {
  const originalCorsOrigin = process.env.CORS_ORIGIN;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCorsOrigin === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = originalCorsOrigin;
    }
  });

  it("200 とグラフ描画用 JSON（最小項目）・CORS ヘッダーを返す", async () => {
    process.env.CORS_ORIGIN = "http://localhost:3000";
    const graphService = createGraphService({
      findGraphPostRows: vi.fn().mockResolvedValue([
        {
          id: "550e8400-e29b-41d4-a716-446655440002",
          title: "新作グラフアプリ",
          url: "https://example.com/new",
          status: "wip",
          createdAt: new Date("2026-12-10T10:00:00.000Z"),
          updatedAt: new Date("2026-12-10T10:05:00.000Z"),
          tagName: "Hono",
        },
        {
          id: "550e8400-e29b-41d4-a716-446655440002",
          title: "新作グラフアプリ",
          url: "https://example.com/new",
          status: "wip",
          createdAt: new Date("2026-12-10T10:00:00.000Z"),
          updatedAt: new Date("2026-12-10T10:05:00.000Z"),
          tagName: "Next.js",
        },
        {
          id: "550e8400-e29b-41d4-a716-446655440001",
          title: "過去作ツール",
          url: "https://example.com/old",
          status: "published",
          createdAt: new Date("2026-12-09T10:00:00.000Z"),
          updatedAt: new Date("2026-12-09T10:00:00.000Z"),
          tagName: null,
        },
      ]),
    });
    const testApp = createApp({ graphService });

    const res = await testApp.request("/api/graph", {
      headers: { Origin: "http://localhost:3000" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
    const rawJson = (await res.json()) as { posts: Array<Record<string, unknown>> };
    const parsed = graphResponseSchema.parse(rawJson);
    expect(parsed.posts).toHaveLength(2);
    expect(parsed.posts[0]).toEqual({
      id: "550e8400-e29b-41d4-a716-446655440002",
      title: "新作グラフアプリ",
      url: "https://example.com/new",
      status: "wip",
      tags: ["Hono", "Next.js"],
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:05:00.000Z",
    });
    expect(parsed.posts[1]?.tags).toEqual([]);
    expect("comment" in (rawJson.posts[0] ?? {})).toBe(false);
    expect("authorDiscordId" in (rawJson.posts[0] ?? {})).toBe(false);
  });

  it("0件時は 200 と空配列を返す", async () => {
    const graphService: GraphService = {
      getGraph: vi.fn().mockResolvedValue({ posts: [] }),
    };
    const testApp = createApp({ graphService });

    const res = await testApp.request("/api/graph");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ posts: [] });
  });

  it("100件超データ時も最新50件＋ランダム50件の最大100件を返す", async () => {
    const rows = Array.from({ length: 120 }, (_, index) => ({
      id: `550e8400-e29b-41d4-a716-${String(index + 1).padStart(12, "0")}`,
      title: `作品 ${index + 1}`,
      url: `https://example.com/works/${index + 1}`,
      status: "published" as const,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, index + 1, 0)),
      updatedAt: new Date(Date.UTC(2026, 11, 1, 0, index + 1, 0)),
      tagName: "TypeScript",
    }));
    const graphService = createGraphService(
      { findGraphPostRows: vi.fn().mockResolvedValue(rows) },
      { randomFn: () => 0.1 },
    );
    const testApp = createApp({ graphService });

    const res = await testApp.request("/api/graph");

    expect(res.status).toBe(200);
    const parsed = graphResponseSchema.parse(await res.json());
    expect(parsed.posts).toHaveLength(100);
    expect(new Set(parsed.posts.map((post) => post.id)).size).toBe(100);
  });

  it("DB 取得失敗時は内部情報を露出せず 500 INTERNAL_SERVER_ERROR を返す", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const graphService: GraphService = {
      getGraph: vi.fn().mockRejectedValue(new Error("postgres://secret:pass@db:5432/app failed")),
    };
    const testApp = createApp({ graphService });

    const res = await testApp.request("/api/graph");

    expect(res.status).toBe(500);
    const rawText = await res.text();
    expect(rawText).not.toContain("postgres://");
    const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("postgres://");
  });

  it("DB 応答データの Zod 検証失敗時は 500 INTERNAL_SERVER_ERROR を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const graphService: GraphService = {
      getGraph: vi.fn().mockImplementation(async () => {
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
    const testApp = createApp({ graphService });

    const res = await testApp.request("/api/graph");

    expect(res.status).toBe(500);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
  });

  it("読み取り専用のため POST /api/graph は 404 NOT_FOUND を返す", async () => {
    const graphService: GraphService = {
      getGraph: vi.fn().mockResolvedValue({ posts: [] }),
    };
    const testApp = createApp({ graphService });

    const res = await testApp.request("/api/graph", { method: "POST" });

    expect(res.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("resolveDbRunner 経由でリクエスト単位の DB を注入できる", async () => {
    const fakeDb = {} as dbClientModule.Database;
    const repositorySpy = vi
      .spyOn(graphServiceModule, "createDrizzleGraphRepository")
      .mockImplementation((getDatabase) => {
        expect(getDatabase?.()).toBe(fakeDb);
        return {
          findGraphPostRows: vi.fn().mockResolvedValue([]),
        };
      });
    const resolveDbRunner = vi.fn().mockReturnValue(
      vi.fn().mockImplementation(async (fn: (db: dbClientModule.Database) => Promise<unknown>) => {
        return fn(fakeDb);
      }),
    );
    const testApp = createApp({ resolveDbRunner });

    const res = await testApp.request("/api/graph");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ posts: [] });
    expect(resolveDbRunner).toHaveBeenCalledTimes(1);
    expect(repositorySpy).toHaveBeenCalledTimes(1);
  });

  it("Workers で HYPERDRIVE 未設定時は Node.js の DB 経路にフォールバックせず 500 を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const nodeDbSpy = vi
      .spyOn(dbClientModule, "runWithNodeDb")
      .mockRejectedValue(new Error("runWithNodeDb should not be called on Workers"));
    const workerApp = createWorkerApp();

    const res = await workerApp.request("/api/graph", undefined, {});

    expect(res.status).toBe(500);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(nodeDbSpy).not.toHaveBeenCalled();
  });
});

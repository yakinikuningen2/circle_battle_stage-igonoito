import { describe, expect, it } from "vitest";
import {
  GRAPH_LATEST_POST_LIMIT,
  GRAPH_RANDOM_POST_LIMIT,
  GRAPH_TOTAL_POST_LIMIT,
  graphPostSchema,
  graphResponseSchema,
} from "./graph-schema";

const createValidGraphPost = (index: number) => ({
  id: `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`,
  title: `作品 ${index}`,
  url: `https://example.com/posts/${index}`,
  status: "published" as const,
  tags: ["TypeScript"],
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T10:00:00.000Z",
});

describe("graphResponseSchema", () => {
  it("グラフ描画用の最小フィールドを受理する", () => {
    const parsed = graphPostSchema.parse({
      id: "550e8400-e29b-41d4-a716-446655440001",
      title: "ノードグラフ検証アプリ",
      url: "https://github.com/logeek/graph",
      status: "wip",
      tags: ["React", "TypeScript"],
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:05:00.000Z",
    });

    expect(parsed).toEqual({
      id: "550e8400-e29b-41d4-a716-446655440001",
      title: "ノードグラフ検証アプリ",
      url: "https://github.com/logeek/graph",
      status: "wip",
      tags: ["React", "TypeScript"],
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:05:00.000Z",
    });
  });

  it("グラフ用の既存作品 URL は認証情報を除いて返す", () => {
    const post = createValidGraphPost(1);
    const url = new URL(post.url);
    url.username = "fixture-user";
    url.password = "fixture-password";
    expect(graphResponseSchema.parse({ posts: [{ ...post, url: url.href }] }).posts).toEqual([
      post,
    ]);
  });

  it("最大100件（最新50件＋ランダム50件）までを受理し、超過を拒否する", () => {
    expect(GRAPH_TOTAL_POST_LIMIT).toBe(GRAPH_LATEST_POST_LIMIT + GRAPH_RANDOM_POST_LIMIT);

    const maxPosts = Array.from({ length: GRAPH_TOTAL_POST_LIMIT }, (_, index) =>
      createValidGraphPost(index),
    );
    expect(graphResponseSchema.parse({ posts: maxPosts }).posts).toHaveLength(100);

    const exceededPosts = Array.from({ length: GRAPH_TOTAL_POST_LIMIT + 1 }, (_, index) =>
      createValidGraphPost(index),
    );
    expect(() => graphResponseSchema.parse({ posts: exceededPosts })).toThrow();
  });

  it("http/https 以外の URL を拒否する", () => {
    expect(() =>
      graphPostSchema.parse({
        ...createValidGraphPost(1),
        url: "javascript:alert(1)",
      }),
    ).toThrow();
  });
});

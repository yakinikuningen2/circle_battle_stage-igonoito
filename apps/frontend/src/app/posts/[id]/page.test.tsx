import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPosts } from "@/lib/api-client";
import PostPage, { generateMetadata } from "./page";

vi.mock("@/lib/api-client", () => ({ fetchPosts: vi.fn() }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      host: "logeek.example",
      "x-forwarded-proto": "https",
    }),
}));

const post = {
  id: "10000000-0000-4000-8000-000000000001",
  title: "作品",
  url: "https://example.com",
  comment: "",
  status: "wip" as const,
  tags: [],
  ogpImageUrl: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("作品詳細ページ", () => {
  beforeEach(() => vi.clearAllMocks());

  it("存在する作品を返す", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([post]);
    const page = await PostPage({ params: Promise.resolve({ id: post.id }) });
    expect(page.props.post).toEqual(post);
  });

  it("存在しない ID と不正な ID は 404 とし、不正な ID では API を呼ばない", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([]);
    await expect(PostPage({ params: Promise.resolve({ id: post.id }) })).rejects.toThrow(
      "NOT_FOUND",
    );
    vi.mocked(fetchPosts).mockClear();
    await expect(PostPage({ params: Promise.resolve({ id: "invalid" }) })).rejects.toThrow(
      "NOT_FOUND",
    );
    expect(fetchPosts).not.toHaveBeenCalled();
  });

  it("API の障害を 404 にせずエラーバウンダリに渡す", async () => {
    vi.mocked(fetchPosts).mockRejectedValue(new Error("API unavailable"));
    await expect(PostPage({ params: Promise.resolve({ id: post.id }) })).rejects.toThrow(
      "API unavailable",
    );
  });

  it("作品ごとの title と OGP メタデータを生成する", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([
      {
        ...post,
        title: "hibana",
        comment: "なぞなぞに答えて花火を打ち上げよう！",
        tags: ["Python", "Vercel"],
        ogpImageUrl: "https://momijyu-hibana.vercel.app/static/ogp.png",
      },
    ]);
    const metadata = await generateMetadata({ params: Promise.resolve({ id: post.id }) });
    expect(metadata.title).toBe("hibana");
    expect(metadata.description).toBe("なぞなぞに答えて花火を打ち上げよう！");
    expect(metadata.openGraph).toMatchObject({
      title: "hibana",
      description: "なぞなぞに答えて花火を打ち上げよう！",
      url: `https://logeek.example/posts/${post.id}`,
      images: [{ url: "https://momijyu-hibana.vercel.app/static/ogp.png" }],
    });
    expect(metadata.twitter).toMatchObject({
      card: "summary_large_image",
      title: "hibana",
      images: ["https://momijyu-hibana.vercel.app/static/ogp.png"],
    });
  });

  it("OGP 画像がない場合や不正 ID・API エラー時は安全にフォールバックする", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([{ ...post, ogpImageUrl: null }]);
    const noImageMeta = await generateMetadata({ params: Promise.resolve({ id: post.id }) });
    expect(noImageMeta.twitter).toMatchObject({ card: "summary" });

    vi.mocked(fetchPosts).mockClear();
    const invalidMeta = await generateMetadata({ params: Promise.resolve({ id: "invalid" }) });
    expect(invalidMeta.title).toBe("作品が見つかりません");
    expect(fetchPosts).not.toHaveBeenCalled();

    vi.mocked(fetchPosts).mockRejectedValue(new Error("API unavailable"));
    expect(await generateMetadata({ params: Promise.resolve({ id: post.id }) })).toEqual({});
  });
});

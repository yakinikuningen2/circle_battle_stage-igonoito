import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPosts } from "./api-client";

const post = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "作品",
  url: "https://example.com",
  comment: "",
  status: "wip",
  tags: [],
  ogpImageUrl: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("fetchPosts", () => {
  it("validates the response and sorts newest first", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    const mock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          posts: [
            post,
            {
              ...post,
              id: "00000000-0000-4000-8000-000000000002",
              createdAt: "2026-02-01T00:00:00Z",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", mock);
    const posts = await fetchPosts();
    expect(posts.map((p) => p.id)).toEqual(["00000000-0000-4000-8000-000000000002", post.id]);
    expect(mock.mock.calls[0][0].href).toBe("https://api.example.com/api/posts");
  });
  it("returns an empty array when no posts exist", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response('{"posts":[]}', { status: 200 })),
    );
    await expect(fetchPosts()).resolves.toEqual([]);
  });
  it("rejects missing configuration without fetching", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    await expect(fetchPosts()).rejects.toThrow();
    expect(mock).not.toHaveBeenCalled();
  });
  it("rejects unsuccessful responses", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("error", { status: 500 })));
    await expect(fetchPosts()).rejects.toThrow();
  });
  it("rejects invalid response data", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ posts: [{ ...post, url: "javascript:alert(1)" }] }), {
          status: 200,
        }),
      ),
    );
    await expect(fetchPosts()).rejects.toThrow();
  });
  it("propagates network failures and cancellation", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    const controller = new AbortController();
    const failure = new Error("network failed");
    const mock = vi.fn().mockRejectedValue(failure);
    vi.stubGlobal("fetch", mock);
    await expect(fetchPosts(controller.signal)).rejects.toBe(failure);
    expect(mock.mock.calls[0][1].signal).toBe(controller.signal);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGraphSnapshot } from "./graph-api";
const post = {
  id: "10000000-0000-4000-8000-000000000001",
  title: "作品",
  status: "published",
  url: "https://example.com/?mode=test#world",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  tags: ["Vercel"],
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
describe("graph server snapshot", () => {
  it("reads only the configured public graph endpoint and validates its response", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    const fetch = vi.fn().mockResolvedValue(Response.json({ posts: [post] }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await expect(fetchGraphSnapshot(signal)).resolves.toEqual([post]);
    expect(fetch.mock.calls[0]?.[0].href).toBe("https://api.example.com/api/graph");
    expect(fetch.mock.calls[0]?.[1]).toEqual({ signal, cache: "no-store", redirect: "error" });
  });
  it("rejects unavailable and malformed snapshots safely", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ posts: [{ ...post, url: "javascript:alert(1)" }] }));
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    await expect(fetchGraphSnapshot(signal)).rejects.toThrow("Graph snapshot unavailable");
    await expect(fetchGraphSnapshot(signal)).rejects.toThrow();
  });
});

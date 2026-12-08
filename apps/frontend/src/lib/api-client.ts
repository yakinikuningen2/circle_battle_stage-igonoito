import { postsListResponseSchema, type PostResponse } from "@logeek/shared";

export async function fetchPosts(signal?: AbortSignal): Promise<PostResponse[]> {
  const baseUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!baseUrl) throw new Error("NEXT_PUBLIC_API_URL is not configured");
  const url = new URL("/api/posts", baseUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Invalid API URL");
  const response = await fetch(url, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(`Posts request failed (${response.status})`);
  const payload: unknown = await response.json();
  return postsListResponseSchema
    .parse(payload)
    .posts.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

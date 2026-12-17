import { graphResponseSchema, type GraphPost } from "@logeek/shared";

export async function fetchGraphSnapshot(signal: AbortSignal): Promise<GraphPost[]> {
  const base = process.env.NEXT_PUBLIC_API_URL;
  if (!base) throw new Error("Graph API is not configured");
  const url = new URL("/api/graph", base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Invalid graph API origin");
  }
  const response = await fetch(url, { signal, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error("Graph snapshot unavailable");
  const payload: unknown = await response.json();
  return graphResponseSchema.parse(payload).posts;
}

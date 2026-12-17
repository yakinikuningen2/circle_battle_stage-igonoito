import type { Metadata } from "next";
import { TechGraph } from "@/components/tech-graph";
import { fetchGraphSnapshot } from "@/lib/graph-api";

export const metadata: Metadata = {
  title: "技術マップ",
  description: "LoGeekの作品と使われている技術をつなぐ星図",
};
export const dynamic = "force-dynamic";

export default async function GraphPage() {
  const posts = await fetchGraphSnapshot(AbortSignal.timeout(6000)).catch(() => null);
  return <TechGraph initialPosts={posts} />;
}

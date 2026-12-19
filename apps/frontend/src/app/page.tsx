import type { Metadata } from "next";
import { PostList } from "@/components/post-list";
import { buildSiteOgpMetadata } from "@/lib/site-metadata";

export function generateMetadata(): Promise<Metadata> {
  return buildSiteOgpMetadata({
    title: "LoGeek — 作品一覧",
    description: "LoGeekの作品ギャラリー",
    path: "/",
    absoluteTitle: true,
  });
}

export default function HomePage() {
  return <PostList />;
}

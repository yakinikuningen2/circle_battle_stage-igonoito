import type { Metadata } from "next";
import { headers } from "next/headers";
import { cache } from "react";
import { PostDetail } from "@/components/post-detail";
import { fetchPosts } from "@/lib/api-client";
import { httpUrlSchema, postIdSchema, type PostResponse } from "@logeek/shared";
import { notFound } from "next/navigation";

const findPostById = cache(async (id: string): Promise<PostResponse | null> => {
  const posts = await fetchPosts(AbortSignal.timeout(10000));
  return posts.find((item) => item.id.toLowerCase() === id.toLowerCase()) ?? null;
});

async function resolveSiteOrigin(): Promise<string | null> {
  const configured = process.env.NEXT_PUBLIC_SITE_URL;
  if (configured) {
    const parsed = httpUrlSchema.safeParse(configured);
    if (parsed.success) return new URL(parsed.data).origin;
  }
  try {
    const requestHeaders = await headers();
    const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
    if (!host) return null;
    const proto = requestHeaders.get("x-forwarded-proto") === "http" ? "http" : "https";
    const parsed = httpUrlSchema.safeParse(`${proto}://${host}`);
    return parsed.success ? new URL(parsed.data).origin : null;
  } catch {
    return null;
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  if (!postIdSchema.safeParse(id).success) {
    return { title: "作品が見つかりません" };
  }

  let post: PostResponse | null;
  try {
    post = await findPostById(id);
  } catch {
    return {};
  }
  if (!post) {
    return { title: "作品が見つかりません" };
  }

  const description =
    post.comment.trim() ||
    (post.tags.length > 0
      ? `${post.title}（${post.tags.slice(0, 3).join(" / ")}）`
      : `${post.title} — LoGeekの作品`);
  const safeImage = post.ogpImageUrl ? httpUrlSchema.safeParse(post.ogpImageUrl) : null;
  const ogImageUrl = safeImage?.success ? safeImage.data : undefined;
  const siteOrigin = await resolveSiteOrigin();
  const canonicalUrl = siteOrigin ? `${siteOrigin}/posts/${post.id}` : undefined;

  return {
    title: post.title,
    description,
    openGraph: {
      title: post.title,
      description,
      type: "article",
      ...(canonicalUrl ? { url: canonicalUrl } : {}),
      ...(ogImageUrl ? { images: [{ url: ogImageUrl }] } : {}),
    },
    twitter: {
      card: ogImageUrl ? "summary_large_image" : "summary",
      title: post.title,
      description,
      ...(ogImageUrl ? { images: [ogImageUrl] } : {}),
    },
  };
}

export default async function PostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!postIdSchema.safeParse(id).success) notFound();
  const post = await findPostById(id);
  if (!post) notFound();
  return <PostDetail post={post} />;
}

import { PostDetail } from "@/components/post-detail";
import { fetchPosts } from "@/lib/api-client";
import { postIdSchema } from "@logeek/shared";
import { notFound } from "next/navigation";

export default async function PostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!postIdSchema.safeParse(id).success) notFound();
  const posts = await fetchPosts(AbortSignal.timeout(10000));
  const post = posts.find((item) => item.id.toLowerCase() === id.toLowerCase());
  if (!post) notFound();
  return <PostDetail post={post} />;
}

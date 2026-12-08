import Link from "next/link";
import { notFound } from "next/navigation";
import { galleryPosts } from "@/lib/gallery-data";
import { PostCard } from "@/components/post-card";
export function generateStaticParams() {
  return Array.from(new Set(galleryPosts.map((post) => post.author.id))).map((id) => ({ id }));
}
export default async function MemberPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const posts = galleryPosts.filter((post) => post.author.id === id);
  const author = posts[0]?.author;
  if (!author) notFound();
  const tags = Array.from(new Set(posts.flatMap((post) => post.tags)));
  return (
    <main id="main-content" className="shell page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      <p className="demo-notice">サンプルプロフィールです。</p>
      <div className="profile">
        <span className="avatar large">{author.name.slice(0, 1)}</span>
        <div>
          <h1>{author.name}</h1>
          <p>{author.bio}</p>
        </div>
      </div>
      <h2 className="profile-heading">使用技術</h2>
      <div className="tags">
        {tags.map((tag) => (
          <Link key={tag} href={`/?tag=${encodeURIComponent(tag)}`}>
            #{tag}
          </Link>
        ))}
      </div>
      <div className="results-heading">
        <h2>作品</h2>
        <span>{posts.length}件</span>
      </div>
      <div className="work-grid">
        {posts.map((post) => (
          <PostCard key={post.id} post={post} details={post} />
        ))}
      </div>
    </main>
  );
}

import Link from "next/link";
import { notFound } from "next/navigation";
import { httpUrlSchema } from "@logeek/shared";
import { galleryPosts } from "@/lib/gallery-data";
import { ShareButton } from "@/components/share-button";

export function generateStaticParams() {
  return galleryPosts.map((post) => ({ id: post.id }));
}
export default async function PostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const post = galleryPosts.find((item) => item.id === id);
  if (!post) notFound();
  const url = httpUrlSchema.safeParse(post.url);
  const related = galleryPosts
    .filter((item) => item.id !== id && item.tags.some((tag) => post.tags.includes(tag)))
    .slice(0, 3);
  return (
    <main id="main-content" className="shell detail-page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      <p className="demo-notice">サンプル作品です。いいね・コメントは準備中です。</p>
      <div className="detail-layout">
        <div>
          <div className="detail-media">画像・動画はありません</div>
          <h1>{post.title}</h1>
          <div className="detail-meta">
            <span className="status">{post.status === "wip" ? "開発中" : "公開済み"}</span>
            <span>投稿日 {post.createdAt.slice(0, 10)}</span>
            <span>更新日 {post.updatedAt.slice(0, 10)}</span>
          </div>
          <Link className="author detail-author" href={`/members/${post.author.id}`}>
            <span className="avatar">{post.author.name.slice(0, 1)}</span>
            {post.author.name}
          </Link>
          <section>
            <h2>作品について</h2>
            <p className="description">{post.description || "コメントはありません。"}</p>
          </section>
          <section>
            <h2>タグ</h2>
            <div className="tags">
              {post.tags.map((tag) => (
                <Link key={tag} href={`/?tag=${encodeURIComponent(tag)}`}>
                  #{tag}
                </Link>
              ))}
            </div>
          </section>
          <div className="detail-actions">
            {url.success && (
              <a className="action-link" href={url.data} target="_blank" rel="noopener noreferrer">
                作品を見る ↗<span className="sr-only">（新しいタブで開く）</span>
              </a>
            )}
            <ShareButton />
            <span>
              ♡ {post.likes} コメント {post.comments}
            </span>
          </div>
          <section className="comments">
            <h2>コメント</h2>
            <p className="muted">コメント機能は準備中です。</p>
          </section>
        </div>
        <aside>
          <h2>関連作品</h2>
          {related.length ? (
            related.map((item) => (
              <Link key={item.id} className="related" href={`/posts/${item.id}`}>
                {item.title}
                <span>{item.author.name}</span>
              </Link>
            ))
          ) : (
            <p className="muted">関連作品はありません。</p>
          )}
        </aside>
      </div>
    </main>
  );
}

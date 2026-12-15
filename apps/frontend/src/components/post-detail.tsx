import { PostPrompt } from "./post-prompt";
import Link from "next/link";
import type { PostResponse } from "@logeek/shared";
import { ShareButton } from "@/components/share-button";

export function PostDetail({ post }: { post: PostResponse }) {
  return (
    <main id="main-content" className="shell detail-page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      <article className="real-detail">
        <div className="detail-title">
          <h1>{post.title}</h1>
          <span className={`detail-status status-${post.status}`}>
            {post.status === "wip" ? "開発中" : "公開中"}
          </span>
        </div>
        <p className="muted">
          投稿日{" "}
          <time dateTime={post.createdAt}>
            {new Intl.DateTimeFormat("ja-JP", {
              timeZone: "Asia/Tokyo",
              year: "numeric",
              month: "2-digit",
              day: "2-digit",
            }).format(new Date(post.createdAt))}
          </time>
        </p>
        {post.ogpImageUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="detail-image" src={post.ogpImageUrl} alt="" />
        )}
        {post.prompt && <PostPrompt prompt={post.prompt} />}
        {post.comment && (
          <section>
            <h2>作品について</h2>
            <p className="description">{post.comment}</p>
          </section>
        )}
        {post.tags.length > 0 && (
          <section>
            <h2>使用技術</h2>
            <div className="tags">
              {post.tags.map((tag, index) => (
                <span key={`${tag}-${index}`}>{tag}</span>
              ))}
            </div>
          </section>
        )}
        <div className="detail-actions">
          <a className="action-link" href={post.url} target="_blank" rel="noopener noreferrer">
            作品を見る ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
          </a>
          <ShareButton />
        </div>
      </article>
    </main>
  );
}

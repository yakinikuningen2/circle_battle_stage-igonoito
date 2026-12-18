import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import { PostTeamCredit } from "@/components/post-team-credit";
import { AuthorByline } from "@/components/author-byline";
import { BackToGalleryLink } from "@/components/back-to-gallery-link";
import { FallbackArtwork } from "@/components/fallback-art";
import { OwnedPostEditor } from "@/components/owned-post-editor";
import { PostPrompt } from "@/components/post-prompt";
import { ShareButton } from "@/components/share-button";

export function PostDetail({ post }: { post: PostResponse }) {
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const safeImage = post.ogpImageUrl ? httpUrlSchema.safeParse(post.ogpImageUrl) : null;

  return (
    <main id="main-content" className="shell detail-page">
      <BackToGalleryLink />
      <article className="real-detail">
        <div className="detail-title">
          <h1>{post.title}</h1>
          <span className={`detail-status status-${post.status}`}>
            {post.status === "wip" ? "開発中" : "公開中"}
          </span>
        </div>
        <p className="muted font-mono text-[12px]">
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
        {post.team && <PostTeamCredit team={post.team} heading="h2" />}
        {post.author && (
          <div className="detail-byline-wrap">
            <AuthorByline author={post.author} accent="cyan" compact={false} />
          </div>
        )}
        {safeImage?.success ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="detail-image" src={safeImage.data} alt="" />
        ) : (
          <div className="detail-image overflow-hidden">
            <FallbackArtwork seed={post.id} accent="cyan" />
          </div>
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
                <span key={`${tag}-${index}`}>#{tag}</span>
              ))}
            </div>
          </section>
        )}
        <div className="detail-actions">
          {safeUrl.success && (
            <a
              className="action-link"
              href={safeUrl.data}
              target="_blank"
              rel="noopener noreferrer"
            >
              作品を開く ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
            </a>
          )}
          <ShareButton />
        </div>
        <OwnedPostEditor key={post.id} postId={post.id} />
      </article>
    </main>
  );
}

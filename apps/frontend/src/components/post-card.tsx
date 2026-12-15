import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";

type CardDetails = {
  author: { id: string; name: string };
  likes: number;
  comments: number;
};

export function PostCard({
  post,
  details,
  showDetail = true,
  liveState,
  onOpen,
}: {
  post: PostResponse;
  details?: CardDetails;
  showDetail?: boolean;
  liveState?: "new" | "updated";
  onOpen?: () => void;
}) {
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const date = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tokyo",
  }).format(new Date(post.createdAt));
  return (
    <article
      data-post-id={post.id}
      data-live-state={liveState}
      aria-labelledby={`post-${post.id}`}
      onClick={
        onOpen
          ? (event) => {
              if (!(event.target as HTMLElement).closest("a, button")) onOpen();
            }
          : undefined
      }
    >
      <Card className={`work-card${liveState ? ` work-card-${liveState}` : ""}`}>
        {post.ogpImageUrl && (
          // The API supplies arbitrary external image hosts, so Next's host allowlist cannot be predetermined.
          // eslint-disable-next-line @next/next/no-img-element
          <img className="work-image" src={post.ogpImageUrl} alt="" loading="lazy" />
        )}
        <div className="work-body">
          <h2 id={`post-${post.id}`}>
            {onOpen ? (
              <button type="button" className="post-modal-trigger" onClick={onOpen}>
                {post.title}
              </button>
            ) : showDetail ? (
              <Link href={`/posts/${post.id}`} prefetch={false}>
                {post.title}
              </Link>
            ) : (
              post.title
            )}
          </h2>
          <div className="work-top">
            <Badge variant="secondary" className={`status status-${post.status}`}>
              {post.status === "wip" ? "開発中" : "公開中"}
            </Badge>
            {liveState === "new" && <span className="live-badge live-badge-new">新着</span>}
            {liveState === "updated" && <span className="live-badge live-badge-updated">更新</span>}
            <time dateTime={post.createdAt}>投稿日 {date}</time>
          </div>
          {details && (
            <Link className="author" href={`/members/${details.author.id}`}>
              <span className="avatar">{details.author.name.slice(0, 1)}</span>
              {details.author.name}
            </Link>
          )}
          <p className="excerpt">{post.comment || "この作品の紹介文はまだありません。"}</p>
          <div className="tags" aria-label="使用技術">
            {(showDetail ? post.tags.slice(0, 3) : post.tags).map((tag, index) => (
              <span key={`${tag}-${index}`}>#{tag}</span>
            ))}
            {showDetail && post.tags.length > 3 && <span>+{post.tags.length - 3}</span>}
          </div>
          <div className="card-bottom">
            {details && (
              <span>
                ♡ {details.likes} コメント {details.comments}
              </span>
            )}
            {safeUrl.success && (
              <a href={safeUrl.data} target="_blank" rel="noopener noreferrer">
                作品を見る ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
              </a>
            )}
            {showDetail && (
              <Link href={`/posts/${post.id}`} prefetch={false}>
                詳細を見る →
              </Link>
            )}
          </div>
        </div>
      </Card>
    </article>
  );
}

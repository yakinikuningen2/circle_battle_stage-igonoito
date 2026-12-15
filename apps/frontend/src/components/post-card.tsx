import type { CSSProperties } from "react";
import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import Link from "next/link";
import { getTagColor } from "@/lib/tag-colors";

type CardDetails = {
  author: { id: string; name: string };
  likes: number;
  comments: number;
};

export function PostCard({
  post,
  details,
  showDetail = true,
  indexLabel,
  liveState,
  onOpen,
  onTagClick,
}: {
  post: PostResponse;
  details?: CardDetails;
  showDetail?: boolean;
  indexLabel?: string;
  liveState?: "new" | "updated";
  onOpen?: () => void;
  onTagClick?: (tag: string) => void;
}) {
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const date = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tokyo",
  }).format(new Date(post.createdAt));

  const visibleTags = showDetail ? post.tags.slice(0, 3) : post.tags;

  return (
    <article
      className={`card${liveState ? ` work-card-${liveState}` : ""}`}
      data-id={post.id}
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
      <div className="cardhead">
        <span className="idx">{indexLabel ?? `#${post.id.slice(0, 6)}`}</span>
        <div className="cardhead-meta">
          {liveState === "new" && <span className="live-badge live-badge-new">新着</span>}
          {liveState === "updated" && <span className="live-badge live-badge-updated">更新</span>}
          <span className={`status ${post.status === "wip" ? "dev" : ""}`}>
            {post.status === "wip" ? "開発中" : "公開中"}
          </span>
        </div>
      </div>

      {post.ogpImageUrl && (
        // The API supplies arbitrary external image hosts, so Next's host allowlist cannot be predetermined.
        // eslint-disable-next-line @next/next/no-img-element
        <img className="card-image" src={post.ogpImageUrl} alt="" loading="lazy" />
      )}

      <div className="body">
        <h3 id={`post-${post.id}`}>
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
        </h3>

        {details && (
          <Link className="author" href={`/members/${details.author.id}`}>
            <span className="avatar">{details.author.name.slice(0, 1)}</span>
            {details.author.name}
          </Link>
        )}

        <p className="desc">{post.comment || "この作品の紹介文はまだありません。"}</p>

        <div className="tags" aria-label="使用技術">
          {visibleTags.map((tag, index) => {
            const style = { "--tagcolor": getTagColor(tag) } as CSSProperties;
            return onTagClick ? (
              <button
                key={`${tag}-${index}`}
                type="button"
                className="tag"
                style={style}
                onClick={() => onTagClick(tag)}
              >
                {tag}
              </button>
            ) : (
              <span key={`${tag}-${index}`} className="tag" style={style}>
                {tag}
              </span>
            );
          })}
          {showDetail && post.tags.length > 3 && (
            <span className="tag-more">+{post.tags.length - 3}</span>
          )}
        </div>
      </div>

      <div className="foot">
        <time className="date" dateTime={post.createdAt}>
          {date}
        </time>
        {details && (
          <span className="foot-meta">
            ♡ {details.likes} ・ {details.comments}
          </span>
        )}
        {safeUrl.success && (
          <a href={safeUrl.data} target="_blank" rel="noopener noreferrer">
            作品 ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
          </a>
        )}
        {onOpen ? (
          <button type="button" onClick={onOpen}>
            詳細 →
          </button>
        ) : showDetail ? (
          <Link href={`/posts/${post.id}`} prefetch={false}>
            詳細 →
          </Link>
        ) : null}
      </div>
    </article>
  );
}

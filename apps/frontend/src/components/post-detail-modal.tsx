"use client";

import { useEffect, useRef, useState } from "react";
import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import Link from "next/link";
import { AuthorByline } from "@/components/author-byline";
import { FallbackArtwork } from "@/components/fallback-art";
import { PostPrompt } from "@/components/post-prompt";

export function PostDetailModal({
  post,
  onClose,
  showDetailLink = true,
}: {
  post: PostResponse;
  onClose: () => void;
  showDetailLink?: boolean;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const safeImage = post.ogpImageUrl ? httpUrlSchema.safeParse(post.ogpImageUrl) : null;
  const safeImageUrl = safeImage?.success ? safeImage.data : null;
  const showOgpImage = Boolean(safeImageUrl) && failedImageUrl !== safeImageUrl;

  const date = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tokyo",
  }).format(new Date(post.createdAt));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="detail-modal"
      aria-labelledby="post-modal-title"
      onClose={onClose}
    >
      <div className="detail-shade" aria-hidden="true" onClick={() => dialogRef.current?.close()} />
      <div className="detail-panel">
        <div className="detail-head">
          <span className="font-mono text-[11px] text-cyan">WORK DETAIL</span>
          <button
            type="button"
            className="detail-close-btn"
            aria-label="閉じる"
            onClick={() => dialogRef.current?.close()}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              aria-hidden="true"
              stroke="currentColor"
              strokeWidth="1.85"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            >
              <path d="M5 5l14 14M19 5 5 19" />
            </svg>
          </button>
        </div>

        <div className="detail-media">
          {showOgpImage && safeImageUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={safeImageUrl}
              src={safeImageUrl}
              alt=""
              className="w-full h-full object-cover"
              onError={() => setFailedImageUrl(safeImageUrl)}
            />
          ) : (
            <FallbackArtwork seed={post.id} accent="cyan" />
          )}
        </div>

        <div className="work-meta">
          <span className={`detail-status status-${post.status}`}>
            {post.status === "wip" ? "開発中" : "公開中"}
          </span>
          <time dateTime={post.createdAt} className="detail-date">
            {date}
          </time>
        </div>

        <h3
          id="post-modal-title"
          className="font-display text-[22px] md:text-[26px] font-bold text-starlight leading-snug"
        >
          {post.title}
        </h3>

        {post.author && (
          <div className="detail-byline-wrap">
            <AuthorByline author={post.author} accent="cyan" compact={false} />
          </div>
        )}

        {post.prompt && <PostPrompt prompt={post.prompt} />}

        <p className="detail-desc text-[14px] leading-relaxed text-starlight-muted">
          {post.comment || "この作品の紹介文はまだありません。"}
        </p>

        {post.tags.length > 0 && (
          <div className="flex flex-wrap gap-2" aria-label="使用技術">
            {post.tags.map((tag, index) => (
              <span key={`${tag}-${index}`} className="tag-chip">
                #{tag}
              </span>
            ))}
          </div>
        )}

        {safeUrl.success && (
          <a className="project-link" href={safeUrl.data} target="_blank" rel="noopener noreferrer">
            <span className="link-icon" aria-hidden="true">
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="1.85"
                strokeLinecap="round"
                strokeLinejoin="round"
                fill="none"
              >
                <path d="M10 14a5 5 0 0 0 7 .1l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 10a5 5 0 0 0-7-.1l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
              </svg>
            </span>
            <span className="project-destination">
              <strong>作品を開く</strong>
              <span className="detail-address">{safeUrl.data}</span>
            </span>
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              aria-hidden="true"
              stroke="currentColor"
              strokeWidth="1.85"
              strokeLinecap="round"
              strokeLinejoin="round"
              fill="none"
            >
              <path d="M5 19 19 5M6 5h13v13" />
            </svg>
            <span className="sr-only">（外部サイト・新しいタブで開く）</span>
          </a>
        )}

        {showDetailLink && (
          <div className="flex justify-end pt-1">
            <Link href={`/posts/${post.id}`} className="action-link">
              詳細ページを見る →
            </Link>
          </div>
        )}
      </div>
    </dialog>
  );
}

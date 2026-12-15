"use client";

import { useState } from "react";
import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import Link from "next/link";
import { AuthorByline } from "@/components/author-byline";
import { FallbackArtwork } from "@/components/fallback-art";

function StatusBadge({ status }: { status: PostResponse["status"] }) {
  if (status === "published") {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-ok-bg text-ok-ink font-mono text-[10px] shrink-0">
        <svg
          viewBox="0 0 24 24"
          className="w-3 h-3 shrink-0"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 2.6 2.6 5.7-5.7" />
        </svg>
        公開中
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-wip-bg text-wip-ink font-mono text-[10px] shrink-0">
      <svg
        viewBox="0 0 24 24"
        className="w-3 h-3 shrink-0"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m10 7-4-4-2 2 4 4m1 0 11 11m-16 0 7-7m4-4 4-4m-6 2 4 4m-2-8 6 6" />
      </svg>
      開発中
    </span>
  );
}

function PostCardThumbnail({
  postId,
  accent,
  safeImageUrl,
  showOgpImage,
  onImageError,
  zoomOnHover,
  badge,
}: {
  postId: string;
  accent: "cyan" | "coral";
  safeImageUrl: string | null;
  showOgpImage: boolean;
  onImageError: (url: string) => void;
  zoomOnHover: boolean;
  badge?: boolean;
}) {
  return (
    <div
      className={`work-thumb aspect-[16/9] w-full overflow-hidden rounded-lg border border-orbit ${zoomOnHover ? "group-hover:border-cyan transition-colors " : ""}relative`}
    >
      {showOgpImage && safeImageUrl ? (
        // The API supplies arbitrary external image hosts, so Next's host allowlist cannot be predetermined.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={safeImageUrl}
          src={safeImageUrl}
          alt=""
          loading="lazy"
          decoding="async"
          className={`w-full h-full object-cover${zoomOnHover ? " group-hover:scale-[1.03] transition-transform duration-500" : ""}`}
          onError={() => onImageError(safeImageUrl)}
        />
      ) : (
        <FallbackArtwork seed={postId} accent={accent} />
      )}
      {badge && (
        <span className="absolute bottom-2.5 left-2.5 px-2.5 py-0.5 rounded-full bg-abyss/90 border border-orbit font-mono text-[10px] text-cyan">
          詳細を開く →
        </span>
      )}
    </div>
  );
}

export function PostCard({
  post,
  index = 0,
  showDetail = true,
  justFinished = false,
  onOpen,
}: {
  post: PostResponse;
  index?: number;
  showDetail?: boolean;
  justFinished?: boolean;
  onOpen?: () => void;
}) {
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const safeImage = post.ogpImageUrl ? httpUrlSchema.safeParse(post.ogpImageUrl) : null;
  const safeImageUrl = safeImage?.success ? safeImage.data : null;
  const showOgpImage = Boolean(safeImageUrl) && failedImageUrl !== safeImageUrl;

  const isFromRight = index % 2 === 1;
  const accent: "cyan" | "coral" = isFromRight ? "cyan" : "coral";
  const nodeLabel = `NODE ${String(index + 1).padStart(2, "0")}`;
  const routeTags = showDetail ? post.tags.slice(0, 3) : post.tags;
  const date = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tokyo",
  }).format(new Date(post.createdAt));

  const cardContent = (
    <div className="work-card rounded-xl bg-abyss-node/85 border border-orbit p-3.5 md:p-4 transition-colors hover:border-cyan/60">
      {onOpen ? (
        <button
          type="button"
          aria-haspopup="dialog"
          className="w-full text-left group flex flex-col gap-2.5"
          onClick={onOpen}
        >
          <PostCardThumbnail
            postId={post.id}
            accent={accent}
            safeImageUrl={safeImageUrl}
            showOgpImage={showOgpImage}
            onImageError={(url) => setFailedImageUrl(url)}
            zoomOnHover
            badge
          />
          <div className="flex items-baseline justify-between gap-3">
            <h2
              id={`post-${post.id}`}
              className="font-display text-[18px] md:text-[20px] font-bold text-starlight group-hover:text-cyan transition-colors leading-snug"
            >
              {post.title}
            </h2>
            <StatusBadge status={post.status} />
          </div>
          {post.prompt && (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-cyan">
              🎲 お題ガチャ作品
            </span>
          )}
          <p className="work-excerpt text-[13px] text-starlight-muted leading-snug">
            {post.comment || "この作品の紹介文はまだありません。"}
          </p>
        </button>
      ) : (
        <div className="flex flex-col gap-2.5">
          <PostCardThumbnail
            postId={post.id}
            accent={accent}
            safeImageUrl={safeImageUrl}
            showOgpImage={showOgpImage}
            onImageError={(url) => setFailedImageUrl(url)}
            zoomOnHover={false}
          />
          <div className="flex items-baseline justify-between gap-3">
            <h2
              id={`post-${post.id}`}
              className="font-display text-[18px] md:text-[20px] font-bold text-starlight leading-snug"
            >
              {showDetail ? (
                <Link href={`/posts/${post.id}`} prefetch={false}>
                  {post.title}
                </Link>
              ) : (
                post.title
              )}
            </h2>
            <StatusBadge status={post.status} />
          </div>
          {post.prompt && (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-cyan">
              🎲 お題ガチャ作品
            </span>
          )}
          <p className="work-excerpt text-[13px] text-starlight-muted leading-snug">
            {post.comment || "この作品の紹介文はまだありません。"}
          </p>
        </div>
      )}

      {post.tags.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-2.5" aria-label="使用技術">
          {routeTags.map((tag, tagIdx) => (
            <span
              key={`${tag}-${tagIdx}`}
              className="font-mono text-[11px] px-2 py-0.5 rounded bg-abyss-plate border border-orbit text-cyan"
            >
              #{tag}
            </span>
          ))}
          {showDetail && post.tags.length > 3 && (
            <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-abyss-plate border border-orbit text-starlight-muted">
              +{post.tags.length - 3}
            </span>
          )}
        </div>
      )}

      {post.author && <AuthorByline author={post.author} accent={accent} compact />}

      <div className="card-bottom-links">
        <time dateTime={post.createdAt} className="font-mono text-[11px] text-starlight-muted">
          投稿日 {date}
        </time>
        <div className="flex items-center gap-3">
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
    </div>
  );

  const nodeCard = (
    <div className="rounded-lg bg-abyss-node border border-orbit px-3.5 py-2 flex flex-col gap-0.5">
      <span className={`font-mono text-[10px] ${accent === "coral" ? "text-coral" : "text-cyan"}`}>
        {nodeLabel}
      </span>
      <span className="font-mono text-[13px] md:text-[14px] font-semibold text-starlight">
        {post.tags.length > 0 ? post.tags.slice(0, 3).join(" → ") : "NO TECH TAGS"}
      </span>
    </div>
  );

  const nodeDot = (
    <span
      className={`orb-node-dot w-4 h-4 md:w-5 md:h-5 rounded-full ${accent === "coral" ? "bg-coral" : "bg-cyan"} border-[3px] md:border-4 border-abyss shrink-0`}
      aria-hidden="true"
    />
  );

  return (
    <article
      aria-labelledby={`post-${post.id}`}
      className={`orb-item ${isFromRight ? "from-right" : "from-left"}${justFinished ? " challenge-result" : ""} grid grid-cols-1 md:grid-cols-12 gap-3 md:gap-6 items-center relative`}
    >
      {isFromRight ? (
        <>
          <div className="node-info md:col-span-6 flex items-center md:justify-end gap-3 md:pr-6 order-2 md:order-1">
            <div className="order-2 md:order-1">{nodeCard}</div>
            <div className="order-1 md:order-2 flex items-center">{nodeDot}</div>
          </div>
          <div className="card-side md:col-span-6 md:pl-6 flex md:justify-start order-1 md:order-2">
            {cardContent}
          </div>
        </>
      ) : (
        <>
          <div className="card-side md:col-span-6 md:pr-6 flex md:justify-end">{cardContent}</div>
          <div className="node-info md:col-span-6 flex items-center gap-3 md:pl-6">
            {nodeDot}
            {nodeCard}
          </div>
        </>
      )}
    </article>
  );
}

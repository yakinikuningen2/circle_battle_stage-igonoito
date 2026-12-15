"use client";

import { useEffect, useRef, type CSSProperties } from "react";
import { httpUrlSchema, type PostResponse } from "@logeek/shared";
import { getTagColor } from "@/lib/tag-colors";

export function PostDetailModal({
  post,
  onClose,
  onTagSelect,
}: {
  post: PostResponse;
  onClose: () => void;
  onTagSelect?: (tag: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const safeImage = post.ogpImageUrl ? httpUrlSchema.safeParse(post.ogpImageUrl) : null;
  const date = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Tokyo",
  }).format(new Date(post.createdAt));
  const statusLabel = post.status === "wip" ? "開発中" : "公開中";

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="dialog"
      aria-labelledby="post-modal-title"
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          const rect = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX < rect.left ||
            event.clientX > rect.right ||
            event.clientY < rect.top ||
            event.clientY > rect.bottom
          ) {
            event.currentTarget.close();
          }
        }
      }}
    >
      <div className="dialogtop">
        <h2 id="post-modal-title">{post.title}</h2>
        <button
          type="button"
          className="close"
          aria-label="閉じる"
          onClick={() => dialogRef.current?.close()}
        >
          ×
        </button>
      </div>
      <p className="muted">
        {date} ・ {statusLabel}
      </p>
      {safeImage?.success ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img className="post-modal-image" src={safeImage.data} alt="" />
      ) : (
        <p className="muted sr-only">画像なし</p>
      )}
      {post.comment && <p className="description">{post.comment}</p>}
      {post.tags.length > 0 && (
        <div className="tags" aria-label="使用技術">
          {post.tags.map((tag, index) => {
            const style = { "--tagcolor": getTagColor(tag) } as CSSProperties;
            return onTagSelect ? (
              <button
                key={`${tag}-${index}`}
                type="button"
                className="tag"
                style={style}
                onClick={() => {
                  onTagSelect(tag);
                  dialogRef.current?.close();
                }}
              >
                {tag}
              </button>
            ) : (
              <span key={`${tag}-${index}`} className="tag" style={style}>
                {tag}
              </span>
            );
          })}
        </div>
      )}
      {safeUrl.success ? (
        <a
          className="dialoglink"
          href={safeUrl.data}
          target="_blank"
          rel="noopener noreferrer"
        >
          作品を見る ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
        </a>
      ) : (
        <p className="muted">この作品に有効なURLは設定されていません。</p>
      )}
    </dialog>
  );
}

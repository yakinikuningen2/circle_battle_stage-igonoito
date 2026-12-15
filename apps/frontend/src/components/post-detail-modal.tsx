"use client";

import { PostPrompt } from "./post-prompt";
import { useEffect, useRef } from "react";
import { httpUrlSchema, type PostResponse } from "@logeek/shared";

export function PostDetailModal({ post, onClose }: { post: PostResponse; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const safeUrl = httpUrlSchema.safeParse(post.url);
  const safeImage = post.ogpImageUrl ? httpUrlSchema.safeParse(post.ogpImageUrl) : null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="post-detail-dialog"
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
      <div className="dialog-heading">
        <h2 id="post-modal-title">{post.title}</h2>
        <button type="button" aria-label="閉じる" onClick={() => dialogRef.current?.close()}>
          ×
        </button>
      </div>
      <span className={`detail-status status-${post.status}`}>
        {post.status === "wip" ? "開発中" : "公開中"}
      </span>
      {safeImage?.success ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img className="post-modal-image" src={safeImage.data} alt="" />
      ) : (
        <p className="muted">画像なし</p>
      )}
      {post.prompt && <PostPrompt prompt={post.prompt} />}
      {post.comment && <p className="description">{post.comment}</p>}
      {post.tags.length > 0 && (
        <div className="tags" aria-label="使用技術">
          {post.tags.map((tag, index) => (
            <span key={`${tag}-${index}`}>#{tag}</span>
          ))}
        </div>
      )}
      {safeUrl.success && (
        <a
          className="post-modal-link"
          href={safeUrl.data}
          target="_blank"
          rel="noopener noreferrer"
        >
          作品を見る ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
        </a>
      )}
    </dialog>
  );
}

"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { PostResponse } from "@logeek/shared";
import { fetchPosts } from "@/lib/api-client";

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "not-found" }
  | { status: "success"; post: PostResponse };

export function PostDetail({ id }: { id: string }) {
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let active = true;
    fetchPosts(controller.signal)
      .then(
        (posts) => {
          if (!active) return;
          const post = posts.find((item) => item.id === id);
          setState(post ? { status: "success", post } : { status: "not-found" });
        },
        () => {
          if (active) setState({ status: "error" });
        },
      )
      .finally(() => clearTimeout(timeout));
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [id, attempt]);
  return (
    <main id="main-content" className="shell detail-page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      {state.status === "loading" && <p role="status">作品を読み込んでいます...</p>}
      {state.status === "not-found" && <p>作品が見つかりません。</p>}
      {state.status === "error" && (
        <div className="empty" role="alert">
          <p>作品を読み込めませんでした。</p>
          <button
            type="button"
            onClick={() => {
              setState({ status: "loading" });
              setAttempt((value) => value + 1);
            }}
          >
            再読み込み
          </button>
        </div>
      )}
      {state.status === "success" && (
        <article className="real-detail">
          <div className="detail-title">
            <h1>{state.post.title}</h1>
            <span className={`detail-status status-${state.post.status}`}>
              {state.post.status === "wip" ? "開発中" : "公開中"}
            </span>
          </div>
          <p className="muted">
            投稿日{" "}
            <time dateTime={state.post.createdAt}>
              {new Intl.DateTimeFormat("ja-JP", {
                timeZone: "Asia/Tokyo",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date(state.post.createdAt))}
            </time>
          </p>
          {state.post.ogpImageUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img className="detail-image" src={state.post.ogpImageUrl} alt="" />
          )}
          {state.post.comment && (
            <section>
              <h2>作品について</h2>
              <p className="description">{state.post.comment}</p>
            </section>
          )}
          {state.post.tags.length > 0 && (
            <section>
              <h2>使用技術</h2>
              <div className="tags">
                {state.post.tags.map((tag, index) => (
                  <span key={`${tag}-${index}`}>{tag}</span>
                ))}
              </div>
            </section>
          )}
          <div className="detail-actions">
            <a
              className="action-link"
              href={state.post.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              作品を見る ↗<span className="sr-only">（外部サイト・新しいタブで開く）</span>
            </a>
          </div>
        </article>
      )}
    </main>
  );
}

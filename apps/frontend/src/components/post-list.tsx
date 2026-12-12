"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { TagFilter } from "@/components/tag-filter";
import { fetchPosts } from "@/lib/api-client";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

export function filterPosts(
  posts: PostResponse[],
  query: string,
  status: string,
  tag = "",
): PostResponse[] {
  const term = query.trim().toLocaleLowerCase();
  return posts.filter(
    (post) =>
      (status === "all" || post.status === status) &&
      (!tag || post.tags.some((value) => value.toLocaleLowerCase() === tag.toLocaleLowerCase())) &&
      (!term || [post.title, ...post.tags].some((text) => text.toLocaleLowerCase().includes(term))),
  );
}

export function getPostTags(posts: PostResponse[]): string[] {
  const tags = new Map<string, string>();
  for (const post of posts) {
    for (const tag of post.tags) {
      const key = tag.toLocaleLowerCase();
      if (tag && !tags.has(key)) tags.set(key, tag);
    }
  }
  return [...tags.values()].sort((a, b) => a.localeCompare(b, "ja"));
}

export function PostGrid({ posts }: { posts: PostResponse[] }) {
  const [selectedPost, setSelectedPost] = useState<PostResponse | null>(null);
  return (
    <>
      <div className="work-grid">
        {posts.map((post) => (
          <PostCard key={post.id} post={post} showDetail onOpen={() => setSelectedPost(post)} />
        ))}
      </div>
      {selectedPost && (
        <PostDetailModal post={selectedPost} onClose={() => setSelectedPost(null)} />
      )}
    </>
  );
}

export function PostList() {
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [tag, setTag] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    let active = true;
    fetchPosts(controller.signal)
      .then(
        (posts) => {
          if (active) setState({ status: "success", posts });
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
  }, [attempt]);
  const filtered = useMemo(
    () => (state.status === "success" ? filterPosts(state.posts, query, status, tag) : []),
    [state, query, status, tag],
  );
  const tags = useMemo(() => (state.status === "success" ? getPostTags(state.posts) : []), [state]);
  const hasFilters = Boolean(query || tag || status !== "all");
  const resetFilters = () => {
    setQuery("");
    setTag("");
    setStatus("all");
  };
  return (
    <main id="main-content" className="shell page gallery-page">
      <div className="gallery-heading">
        <h1>作品一覧</h1>
        {state.status === "success" && <span aria-live="polite">{filtered.length}件</span>}
        <button
          type="button"
          className="register-button"
          onClick={() => dialog.current?.showModal()}
        >
          ＋ 作品を登録
        </button>
      </div>
      <div className="gallery-controls">
        <label className="sr-only" htmlFor="gallery-search">
          作品名・技術タグで検索
        </label>
        <input
          id="gallery-search"
          type="search"
          placeholder="作品名・技術タグで検索"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="sr-only" htmlFor="gallery-sort">
          並べ替え
        </label>
        <select id="gallery-sort" defaultValue="new">
          <option value="new">並べ替え：新着順</option>
          <option disabled>人気順（準備中）</option>
          <option disabled>コメント数順（準備中）</option>
        </select>
        <label className="sr-only" htmlFor="gallery-status">
          公開状態
        </label>
        <select
          id="gallery-status"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="all">ステータス：すべて</option>
          <option value="published">公開中</option>
          <option value="wip">開発中</option>
        </select>
      </div>
      {state.status === "success" && (
        <div className="gallery-filter-actions">
          <TagFilter tags={tags} selectedTag={tag} onChange={setTag} />
          {hasFilters && (
            <button type="button" onClick={resetFilters}>
              条件をリセット
            </button>
          )}
        </div>
      )}
      <div className="gallery-categories" aria-label="カテゴリ">
        <span className="category-active">すべて</span>
        <span>カテゴリ絞り込み・開発形態は準備中</span>
      </div>
      <section id="works" aria-label="作品一覧">
        {state.status === "loading" && (
          <p role="status" className="muted">
            作品を読み込んでいます...
          </p>
        )}
        {state.status === "error" && (
          <div className="empty" role="alert">
            <p>作品を読み込めませんでした。時間をおいてもう一度お試しください。</p>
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
        {state.status === "success" &&
          (filtered.length ? (
            <PostGrid posts={filtered} />
          ) : (
            <div className="empty">
              {state.posts.length ? "条件に合う作品がありません。" : "作品はまだありません。"}
            </div>
          ))}
      </section>
      <dialog ref={dialog} className="register-dialog" aria-labelledby="register-title">
        <div className="dialog-heading">
          <h2 id="register-title">作品の登録方法</h2>
          <form method="dialog">
            <button aria-label="閉じる">×</button>
          </form>
        </div>
        <p>サークルメンバーは、Discordの登録が許可されたチャンネルから作品を登録できます。</p>
        <ol>
          <li>
            登録用チャンネルで <code>/register</code> を実行します。
          </li>
          <li>フォームにタイトルと作品URLを入力します。コメントとタグは任意です。</li>
          <li>公開ステータスを選んで送信します。未選択の場合は「開発中」になります。</li>
        </ol>
        <p>登録後、このページを再読み込みすると作品一覧に表示されます。</p>
      </dialog>
    </main>
  );
}

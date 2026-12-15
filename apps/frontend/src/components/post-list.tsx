"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PostResponse } from "@logeek/shared";
import { LiveUpdateStatus } from "@/components/live-update-status";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { TagFilter } from "@/components/tag-filter";
import { PostEvents, type ConnectionStatus } from "@/lib/post-events";

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "success"; posts: PostResponse[] };

export type LivePostState = "new" | "updated";

const LIVE_HIGHLIGHT_MS = 4000;

export function detectLiveChanges(
  previous: Map<string, string> | null,
  posts: PostResponse[],
): {
  created: string[];
  updated: string[];
  nextSnapshot: Map<string, string>;
} {
  const nextSnapshot = new Map<string, string>();
  const created: string[] = [];
  const updated: string[] = [];

  for (const post of posts) {
    nextSnapshot.set(post.id, post.updatedAt);
    if (!previous) continue;
    const prevUpdatedAt = previous.get(post.id);
    if (prevUpdatedAt === undefined) {
      created.push(post.id);
    } else if (prevUpdatedAt !== post.updatedAt) {
      updated.push(post.id);
    }
  }

  return { created, updated, nextSnapshot };
}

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

export function PostGrid({
  posts,
  liveStates,
}: {
  posts: PostResponse[];
  liveStates?: Record<string, LivePostState>;
}) {
  const [selectedPost, setSelectedPost] = useState<PostResponse | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<{ postId: string; top: number } | null>(null);

  const captureAnchor = useCallback(() => {
    const grid = gridRef.current;
    if (!grid || typeof window === "undefined") return;

    const active = document.activeElement;
    if (active && grid.contains(active)) {
      const card = (active as HTMLElement).closest<HTMLElement>("[data-post-id]");
      const postId = card?.dataset.postId;
      if (card && postId) {
        anchorRef.current = { postId, top: card.getBoundingClientRect().top };
        return;
      }
    }

    if (window.scrollY > 0) {
      const cards = grid.querySelectorAll<HTMLElement>("[data-post-id]");
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < window.innerHeight && card.dataset.postId) {
          anchorRef.current = { postId: card.dataset.postId, top: rect.top };
          return;
        }
      }
    }

    anchorRef.current = null;
  }, []);

  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;

    window.addEventListener("scroll", captureAnchor, { passive: true });
    grid.addEventListener("focusin", captureAnchor);
    return () => {
      window.removeEventListener("scroll", captureAnchor);
      grid.removeEventListener("focusin", captureAnchor);
    };
  }, [captureAnchor]);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    const anchor = anchorRef.current;
    if (grid && anchor) {
      const cards = grid.querySelectorAll<HTMLElement>("[data-post-id]");
      for (const card of cards) {
        if (card.dataset.postId === anchor.postId) {
          const delta = card.getBoundingClientRect().top - anchor.top;
          if (Math.abs(delta) > 1 && typeof window.scrollBy === "function") {
            window.scrollBy(0, delta);
          }
          break;
        }
      }
    }
    captureAnchor();
  }, [posts, captureAnchor]);

  return (
    <>
      <div className="work-grid" ref={gridRef}>
        {posts.map((post) => (
          <PostCard
            key={post.id}
            post={post}
            showDetail
            liveState={liveStates?.[post.id]}
            onOpen={() => setSelectedPost(post)}
          />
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
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("connecting");
  const [liveStates, setLiveStates] = useState<Record<string, LivePostState>>({});
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [tag, setTag] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const events = useRef<PostEvents | null>(null);
  const knownPostsRef = useRef<Map<string, string> | null>(null);
  const clearTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const scheduleClear = useCallback((postId: string) => {
    const existing = clearTimersRef.current.get(postId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      clearTimersRef.current.delete(postId);
      setLiveStates((prev) => {
        if (!(postId in prev)) return prev;
        const next = { ...prev };
        delete next[postId];
        return next;
      });
    }, LIVE_HIGHLIGHT_MS);
    clearTimersRef.current.set(postId, timer);
  }, []);

  const handlePostsState = useCallback(
    (nextState: State) => {
      if (nextState.status === "success") {
        const { created, updated, nextSnapshot } = detectLiveChanges(
          knownPostsRef.current,
          nextState.posts,
        );
        knownPostsRef.current = nextSnapshot;

        if (created.length > 0 || updated.length > 0) {
          setLiveStates((prev) => {
            const next = { ...prev };
            for (const id of created) next[id] = "new";
            for (const id of updated) next[id] = "updated";
            return next;
          });
          for (const id of created) scheduleClear(id);
          for (const id of updated) scheduleClear(id);
        }
      }
      setState(nextState);
    },
    [scheduleClear],
  );

  useEffect(() => {
    const timers = clearTimersRef.current;
    const client = new PostEvents(handlePostsState, setConnectionStatus);
    events.current = client;
    client.start();
    return () => {
      events.current = null;
      client.stop();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [handlePostsState]);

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
        <LiveUpdateStatus status={connectionStatus} />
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
                void events.current?.sync();
              }}
            >
              再読み込み
            </button>
          </div>
        )}
        {state.status === "success" &&
          (filtered.length ? (
            <PostGrid posts={filtered} liveStates={liveStates} />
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
        <p>
          接続中は作品一覧が自動更新されます。反映されない場合はページを再読み込みしてください。
        </p>
      </dialog>
    </main>
  );
}

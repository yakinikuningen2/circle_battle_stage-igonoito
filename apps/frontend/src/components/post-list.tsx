"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChallengeRail } from "./challenge-rail";
import { publicChallengeSchema, type PublicChallenge, type PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { TagFilter } from "@/components/tag-filter";
import { PostEvents } from "@/lib/post-events";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

export function filterPosts(
  posts: PostResponse[],
  query: string,
  status: string,
  tag = "",
  gachaOnly = false,
): PostResponse[] {
  const term = query.trim().toLocaleLowerCase();
  return posts.filter(
    (post) =>
      (!gachaOnly || !!post.prompt) &&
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

export function PostGrid({ posts, finishedId }: { posts: PostResponse[]; finishedId?: string }) {
  const [selectedPost, setSelectedPost] = useState<PostResponse | null>(null);
  return (
    <>
      <div className="work-grid">
        {posts.map((post) => (
          <PostCard
            key={post.id}
            post={post}
            justFinished={post.id === finishedId}
            showDetail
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
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [gachaOnly, setGachaOnly] = useState(false);
  const [tag, setTag] = useState("");
  const [challenges, setChallenges] = useState<PublicChallenge[]>([]);
  const [completions, setCompletions] = useState<{ id: string; post: PostResponse }[]>([]);
  const finished = completions[0] ?? null;
  const [syncFailed, setSyncFailed] = useState(false);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    if (!finished) return;
    const timeout = setTimeout(() => {
      setCompletions((items) => items.filter(({ id }) => id !== finished.id));
    }, 5000);
    return () => clearTimeout(timeout);
  }, [finished]);
  const dialog = useRef<HTMLDialogElement>(null);
  const events = useRef<PostEvents | null>(null);
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const refresh = async (completed?: { id: string; post: PostResponse }) => {
      clearTimeout(timer);
      controller?.abort();
      if (completed) {
        setChallenges((items) => items.filter((item) => item.id !== completed.id));
        setCompletions((items) =>
          items.some((item) => item.id === completed.id) ? items : [...items, completed],
        );
      }
      controller = new AbortController();
      const { signal } = controller;
      try {
        const res = await fetch(
          new URL("/api/activity/challenges", process.env.NEXT_PUBLIC_API_URL),
          { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) },
        );
        if (!res.ok) throw new Error("Challenge sync failed");
        const next = publicChallengeSchema.array().parse(await res.json());
        if (!signal.aborted) {
          setChallenges(next);
          setSyncFailed(false);
          failures = 0;
        }
      } catch {
        if (!signal.aborted) {
          setSyncFailed(true);
          timer = setTimeout(() => void refresh(), Math.min(60000, 3000 * 2 ** failures++));
        }
      }
    };
    retry.current = refresh;
    const client = new PostEvents(setState, refresh, (postId) => {
      setCompletions((items) => items.filter(({ post }) => post.id !== postId));
    });
    events.current = client;
    client.start();
    return () => {
      controller?.abort();
      clearTimeout(timer);
      events.current = null;
      client.stop();
    };
  }, []);
  const filtered = useMemo(
    () =>
      state.status === "success" ? filterPosts(state.posts, query, status, tag, gachaOnly) : [],
    [state, query, status, tag, gachaOnly],
  );
  const tags = useMemo(() => (state.status === "success" ? getPostTags(state.posts) : []), [state]);
  const hasFilters = Boolean(gachaOnly || query || tag || status !== "all");
  const resetFilters = () => {
    setGachaOnly(false);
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
      {syncFailed && (
        <p role="status" className="muted">
          挑戦一覧を再取得しています。表示が古い場合があります。{" "}
          <button type="button" onClick={() => retry.current()}>
            再試行
          </button>
        </p>
      )}
      <ChallengeRail items={challenges} finished={finished} />
      <div className="gallery-categories" aria-label="カテゴリ">
        <button type="button" aria-pressed={!gachaOnly} onClick={() => setGachaOnly(false)}>
          すべて
        </button>
        <button type="button" aria-pressed={gachaOnly} onClick={() => setGachaOnly(true)}>
          お題ガチャ作品
        </button>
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
            <PostGrid posts={filtered} finishedId={finished?.post.id} />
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

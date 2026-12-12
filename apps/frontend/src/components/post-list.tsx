"use client";
import { useEffect, useMemo, useState } from "react";
import type { PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { HomeIntro } from "@/components/home-intro";
import { TagFilter } from "@/components/tag-filter";
import { fetchPosts } from "@/lib/api-client";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

export function filterPosts(
  posts: PostResponse[],
  query: string,
  status: string,
  tag: string,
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
          <PostCard
            key={post.id}
            post={post}
            showDetail={false}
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
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [tag, setTag] = useState("");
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
    <main id="main-content" className="shell page">
      <HomeIntro posts={state.status === "success" ? state.posts : undefined} />
      <section id="works" aria-labelledby="works-title">
        <div className="results-heading">
          <h2 id="works-title">作品一覧</h2>
          {state.status === "success" && <span aria-live="polite">{filtered.length}件</span>}
        </div>
        <p className="works-description">サークルメンバーの作品を新着順に紹介します。</p>
        {state.status === "success" && (
          <div className="filters" aria-label="作品の絞り込み">
            <div className="filter-row">
              <label htmlFor="post-search">検索</label>
              <input
                id="post-search"
                type="search"
                placeholder="作品名・技術タグで検索"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <label htmlFor="post-status">公開状態</label>
              <select
                id="post-status"
                value={status}
                onChange={(event) => setStatus(event.target.value)}
              >
                <option value="all">すべて</option>
                <option value="wip">開発中</option>
                <option value="published">公開中</option>
              </select>
            </div>
            <div className="active-filters">
              <TagFilter tags={tags} selectedTag={tag} onChange={setTag} />
              {hasFilters && (
                <button type="button" onClick={resetFilters}>
                  条件をリセット
                </button>
              )}
            </div>
          </div>
        )}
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
    </main>
  );
}

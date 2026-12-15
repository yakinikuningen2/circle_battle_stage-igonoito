"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { TagFilter } from "@/components/tag-filter";
import { PostEvents } from "@/lib/post-events";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

const MAX_QUICK_TAG_PILLS = 7;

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
      (!term ||
        [post.title, post.author?.displayName ?? "", ...post.tags].some((text) =>
          text.toLocaleLowerCase().includes(term),
        )),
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

function getQuickFilterTags(posts: PostResponse[]): string[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const post of posts) {
    for (const tag of post.tags) {
      if (!tag) continue;
      const key = tag.toLocaleLowerCase();
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { label: tag, count: 1 });
      }
    }
  }
  return [...counts.values()]
    .sort((a, b) =>
      b.count !== a.count ? b.count - a.count : a.label.localeCompare(b.label, "ja"),
    )
    .slice(0, MAX_QUICK_TAG_PILLS)
    .map((entry) => entry.label);
}

export function PostGrid({ posts }: { posts: PostResponse[] }) {
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const selectedPost = useMemo(
    () => (selectedPostId ? (posts.find((post) => post.id === selectedPostId) ?? null) : null),
    [posts, selectedPostId],
  );
  return (
    <>
      <div className="relative py-2 flex flex-col gap-8 md:gap-5">
        <svg
          className="hidden md:block absolute left-1/2 -translate-x-1/2 top-0 bottom-0 w-20 h-full pointer-events-none"
          preserveAspectRatio="none"
          viewBox="0 0 160 1800"
          aria-hidden="true"
        >
          <path
            d="M80 0 C 130 220, 30 420, 80 620 C 130 820, 30 1020, 80 1220 C 130 1420, 30 1620, 80 1800"
            stroke="#1E3354"
            strokeWidth="2"
            fill="none"
          />
          <path
            d="M80 0 C 130 220, 30 420, 80 620 C 130 820, 30 1020, 80 1220 C 130 1420, 30 1620, 80 1800"
            stroke="#38BDF8"
            strokeWidth="1.5"
            strokeDasharray="6 10"
            fill="none"
            opacity="0.6"
          />
        </svg>
        {posts.map((post, index) => (
          <PostCard
            key={post.id}
            post={post}
            index={index}
            showDetail
            onOpen={() => setSelectedPostId(post.id)}
          />
        ))}
      </div>
      {selectedPost && (
        <PostDetailModal post={selectedPost} onClose={() => setSelectedPostId(null)} />
      )}
    </>
  );
}

export function PostList() {
  const [state, setState] = useState<State>({ status: "loading" });
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [tag, setTag] = useState("");
  const events = useRef<PostEvents | null>(null);

  useEffect(() => {
    const client = new PostEvents(setState);
    events.current = client;
    client.start();
    return () => {
      events.current = null;
      client.stop();
    };
  }, []);

  const filtered = useMemo(
    () => (state.status === "success" ? filterPosts(state.posts, query, status, tag) : []),
    [state, query, status, tag],
  );
  const tags = useMemo(() => (state.status === "success" ? getPostTags(state.posts) : []), [state]);
  const quickTags = useMemo(
    () => (state.status === "success" ? getQuickFilterTags(state.posts) : []),
    [state],
  );
  const hasFilters = Boolean(query || tag || status !== "all");
  const resetFilters = () => {
    setQuery("");
    setTag("");
    setStatus("all");
  };

  return (
    <main id="main-content" className="shell flex-1 pt-5 pb-12 flex flex-col gap-4">
      <h1 className="sr-only">LoGeek 作品一覧</h1>

      <div className="orbital-controls">
        <div className="orbital-search-row">
          <div className="orbital-search-box">
            <svg
              viewBox="0 0 24 24"
              className="w-4 h-4 shrink-0 text-starlight-muted"
              aria-hidden="true"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="10" cy="10" r="6.7" />
              <path d="m15 15 6 6" />
            </svg>
            <label className="sr-only" htmlFor="gallery-search">
              作品・作者・技術を検索
            </label>
            <input
              id="gallery-search"
              type="search"
              placeholder="作品・作者・技術を検索"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>

          <div className="orbital-meta-controls">
            <label className="sr-only" htmlFor="gallery-status">
              公開状態
            </label>
            <select
              id="gallery-status"
              className="orbital-select"
              value={status}
              onChange={(event) => setStatus(event.target.value)}
            >
              <option value="all">ステータス：すべて</option>
              <option value="published">公開中</option>
              <option value="wip">開発中</option>
            </select>

            {state.status === "success" && (
              <span className="orbital-count" aria-live="polite">
                {filtered.length}件
              </span>
            )}

            {hasFilters && (
              <button type="button" className="orbital-reset-btn" onClick={resetFilters}>
                条件をリセット
              </button>
            )}
          </div>
        </div>

        {state.status === "success" && tags.length > 0 && (
          <div className="flex flex-col items-center gap-2.5">
            <div className="tech-filters" role="group" aria-label="技術ノードで絞り込み">
              <button
                type="button"
                className="orb-node-btn"
                aria-pressed={tag === ""}
                onClick={() => setTag("")}
              >
                ALL NODES
              </button>
              {quickTags.map((quickTag) => {
                const isSelected = tag.toLocaleLowerCase() === quickTag.toLocaleLowerCase();
                return (
                  <button
                    key={quickTag}
                    type="button"
                    className="orb-node-btn"
                    aria-pressed={isSelected}
                    onClick={() => setTag(isSelected ? "" : quickTag)}
                  >
                    #{quickTag}
                  </button>
                );
              })}
            </div>
            {tags.length > MAX_QUICK_TAG_PILLS && (
              <TagFilter tags={tags} selectedTag={tag} onChange={setTag} />
            )}
          </div>
        )}
      </div>

      <section id="works" aria-label="作品一覧">
        {state.status === "loading" && (
          <p role="status" className="muted text-center py-8">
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
            <PostGrid posts={filtered} />
          ) : (
            <div className="empty">
              <p>
                {state.posts.length ? "条件に合う作品がありません。" : "作品はまだありません。"}
              </p>
              {hasFilters && (
                <button type="button" onClick={resetFilters}>
                  条件をリセット
                </button>
              )}
            </div>
          ))}
      </section>
    </main>
  );
}

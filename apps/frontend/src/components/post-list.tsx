"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChallengeRail } from "./challenge-rail";
import { publicChallengeSchema, type PublicChallenge, type PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { TagFilter } from "@/components/tag-filter";
import {
  buildGalleryFilterSearch,
  GALLERY_RESET_EVENT,
  GALLERY_SEARCH_STORAGE_KEY,
  parseGalleryFilterSearch,
} from "@/lib/gallery-filters";
import { PostEvents } from "@/lib/post-events";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

const MAX_QUICK_TAG_PILLS = 7;
export {
  buildGalleryFilterSearch,
  GALLERY_RESET_EVENT,
  GALLERY_SEARCH_STORAGE_KEY,
  parseGalleryFilterSearch,
  type GalleryFilterState,
} from "@/lib/gallery-filters";

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ja");
}

function extractUrlHandle(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/^@/, "");
  } catch {
    return "";
  }
}

export function filterPosts(
  posts: PostResponse[],
  query: string,
  status: string,
  tag = "",
  gachaOnly = false,
): PostResponse[] {
  const tokens = normalizeSearchText(query).trim().split(/\s+/).filter(Boolean);
  const normalizedSelectedTag = normalizeSearchText(tag);
  return posts.filter((post) => {
    if (gachaOnly && !post.prompt) return false;
    if (status !== "all" && post.status !== status) return false;
    if (
      normalizedSelectedTag &&
      !post.tags.some((value) => normalizeSearchText(value) === normalizedSelectedTag)
    ) {
      return false;
    }
    if (tokens.length === 0) return true;

    const normalizedTags = post.tags.map(normalizeSearchText);
    const searchableFields = [
      post.title,
      post.author?.displayName ?? "",
      extractUrlHandle(post.author?.githubUrl),
      extractUrlHandle(post.author?.xUrl),
      ...post.tags,
    ]
      .filter(Boolean)
      .map(normalizeSearchText);

    return tokens.every((token) => {
      if (token.startsWith("#")) {
        const tagToken = token.slice(1);
        if (!tagToken) return normalizedTags.length > 0;
        return (
          normalizedTags.some((value) => value.includes(tagToken)) ||
          searchableFields.some((field) => field.includes(token))
        );
      }
      return searchableFields.some((field) => field.includes(token));
    });
  });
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

export function PostGrid({ posts, finishedId }: { posts: PostResponse[]; finishedId?: string }) {
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const selectedPost = useMemo(
    () => (selectedPostId ? (posts.find((post) => post.id === selectedPostId) ?? null) : null),
    [posts, selectedPostId],
  );

  // 絞り込み条件や一覧更新で表示対象から外れた場合は選択 ID も破棄し、条件解除時の意図しない再表示を防ぐ
  useEffect(() => {
    if (selectedPostId !== null && selectedPost === null) {
      setSelectedPostId(null);
    }
  }, [selectedPostId, selectedPost]);

  const observeNewItems = useCallback(() => {
    const container = gridRef.current;
    const observer = observerRef.current;
    if (!container || !observer) return;
    for (const item of container.querySelectorAll<HTMLElement>(".orb-item")) {
      if (!item.classList.contains("entered")) {
        item.classList.add("waiting");
        observer.observe(item);
      }
    }
  }, []);

  // スクロール位置に応じて .orb-item の waiting / entered を切り替え、左右スライドインを発火させる
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !("IntersectionObserver" in window) ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }

    const motionQuery = window.matchMedia("(prefers-reduced-motion: no-preference)");
    const revealRatio = 0.12;
    const container = gridRef.current;

    const startObserving = () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      const currentContainer = gridRef.current;
      if (!currentContainer) return;

      if (!motionQuery.matches) {
        for (const item of currentContainer.querySelectorAll<HTMLElement>(".orb-item")) {
          item.classList.remove("waiting", "entered");
        }
        return;
      }

      const headerHeight = document.querySelector("header")?.offsetHeight ?? 0;
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const target = entry.target as HTMLElement;
            if (!entry.isIntersecting) {
              target.classList.remove("entered");
              target.classList.add("waiting");
            } else if (
              entry.intersectionRatio >= revealRatio ||
              entry.boundingClientRect.top < window.innerHeight * 0.85
            ) {
              target.classList.remove("waiting");
              target.classList.add("entered");
            }
          }
        },
        { rootMargin: `-${headerHeight}px 0px 0px 0px`, threshold: [0, revealRatio] },
      );

      observerRef.current = observer;
      observeNewItems();
    };

    startObserving();
    motionQuery.addEventListener?.("change", startObserving);

    return () => {
      motionQuery.removeEventListener?.("change", startObserving);
      observerRef.current?.disconnect();
      observerRef.current = null;
      // StrictMode の二重実行等で observer 解除後に .waiting (opacity: 0) が残留するのを防ぐ
      if (container) {
        for (const item of container.querySelectorAll<HTMLElement>(".orb-item")) {
          item.classList.remove("waiting");
        }
      }
    };
  }, [observeNewItems]);

  useEffect(() => {
    observeNewItems();
  }, [posts, observeNewItems]);

  return (
    <>
      <div
        ref={gridRef}
        className="relative py-2 flex flex-col gap-8 md:gap-5"
        onFocusCapture={(event) => {
          const item =
            event.target instanceof HTMLElement
              ? event.target.closest<HTMLElement>(".orb-item")
              : null;
          if (item?.classList.contains("waiting")) {
            item.classList.remove("waiting");
            item.classList.add("entered");
          }
        }}
      >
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
            justFinished={post.id === finishedId}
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
  const [status, setStatus] = useState<"all" | "published" | "wip">("all");
  const [gachaOnly, setGachaOnly] = useState(false);
  const [tag, setTag] = useState("");
  const [filtersReady, setFiltersReady] = useState(false);
  const [challenges, setChallenges] = useState<PublicChallenge[]>([]);
  const [completions, setCompletions] = useState<{ id: string; post: PostResponse }[]>([]);
  const finished = completions[0] ?? null;
  const [syncFailed, setSyncFailed] = useState(false);
  const retry = useRef<() => void>(() => {});
  const resetFilters = useCallback(() => {
    setGachaOnly(false);
    setQuery("");
    setTag("");
    setStatus("all");
  }, []);

  useEffect(() => {
    const syncFromLocation = () => {
      const parsed = parseGalleryFilterSearch(window.location.search);
      setQuery(parsed.query);
      setStatus(parsed.status);
      setTag(parsed.tag);
      setGachaOnly(parsed.gachaOnly);
    };
    syncFromLocation();
    setFiltersReady(true);
    window.addEventListener("popstate", syncFromLocation);
    window.addEventListener(GALLERY_RESET_EVENT, resetFilters);
    return () => {
      window.removeEventListener("popstate", syncFromLocation);
      window.removeEventListener(GALLERY_RESET_EVENT, resetFilters);
    };
  }, [resetFilters]);

  useEffect(() => {
    if (!filtersReady) return;
    const nextSearch = buildGalleryFilterSearch({ query, status, tag, gachaOnly });
    try {
      if (nextSearch) {
        window.sessionStorage.setItem(GALLERY_SEARCH_STORAGE_KEY, nextSearch);
      } else {
        window.sessionStorage.removeItem(GALLERY_SEARCH_STORAGE_KEY);
      }
    } catch {
      // sessionStorage が使えない環境でも絞り込み動作を継続する
    }
    if (window.location.search !== nextSearch) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${nextSearch}${window.location.hash}`,
      );
    }
  }, [filtersReady, query, status, tag, gachaOnly]);
  useEffect(() => {
    if (!finished) return;
    const timeout = setTimeout(() => {
      setCompletions((items) => items.filter(({ id }) => id !== finished.id));
    }, 5000);
    return () => clearTimeout(timeout);
  }, [finished]);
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
  const quickTags = useMemo(
    () => (state.status === "success" ? getQuickFilterTags(state.posts) : []),
    [state],
  );
  const hasFilters = Boolean(gachaOnly || query || tag || status !== "all");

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
              onChange={(event) => {
                const value = event.target.value;
                setStatus(value === "published" || value === "wip" ? value : "all");
              }}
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
          <div className="flex flex-col items-center gap-2.5 w-full min-w-0">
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

      {syncFailed && (
        <p role="status" className="muted">
          挑戦一覧を再取得しています。表示が古い場合があります。{" "}
          <button type="button" className="underline text-cyan" onClick={() => retry.current()}>
            再試行
          </button>
        </p>
      )}
      <ChallengeRail items={challenges} finished={finished} />
      <div className="gallery-categories" role="group" aria-label="カテゴリ">
        <button type="button" aria-pressed={!gachaOnly} onClick={() => setGachaOnly(false)}>
          すべて
        </button>
        <button type="button" aria-pressed={gachaOnly} onClick={() => setGachaOnly(true)}>
          お題ガチャ作品
        </button>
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
            <PostGrid posts={filtered} finishedId={finished?.post.id} />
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

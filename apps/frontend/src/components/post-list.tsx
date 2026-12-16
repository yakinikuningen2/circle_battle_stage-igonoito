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
  parseGalleryFilterSearch,
} from "@/lib/gallery-filters";
import { PostEvents, WEB_CHALLENGE_STARTED_EVENT } from "@/lib/post-events";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

const MAX_QUICK_TAG_PILLS = 7;
export {
  buildGalleryFilterSearch,
  GALLERY_RESET_EVENT,
  parseGalleryFilterSearch,
  type GalleryFilterState,
} from "@/lib/gallery-filters";

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ja");
}

export function isSameNormalizedTag(selectedTag: string, candidateTag: string): boolean {
  const normalizedSelected = normalizeSearchText(selectedTag).trim();
  return (
    normalizedSelected !== "" && normalizedSelected === normalizeSearchText(candidateTag).trim()
  );
}

function extractUrlHandle(rawUrl: string | null | undefined): string {
  if (!rawUrl) return "";
  try {
    return new URL(rawUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/^@/, "");
  } catch {
    return "";
  }
}

type SearchToken =
  { kind: "anyTag" } | { kind: "tag"; value: string } | { kind: "text"; value: string };

function collectKnownNormalizedTags(posts: readonly PostResponse[]): string[] {
  const unique = new Set<string>();
  for (const post of posts) {
    for (const rawTag of post.tags) {
      const normalized = normalizeSearchText(rawTag).trim();
      if (normalized) unique.add(normalized);
    }
  }
  // 空白を含む複合タグ（Tailwind CSS 等）を短い単語より先に照合するため長い順に並べる
  return [...unique].sort((a, b) => b.length - a.length);
}

function parseSearchTokens(query: string, knownTags: readonly string[]): SearchToken[] {
  const normalized = normalizeSearchText(query).trim();
  const tokens: SearchToken[] = [];
  let index = 0;

  while (index < normalized.length) {
    while (index < normalized.length && /\s/.test(normalized[index]!)) {
      index += 1;
    }
    if (index >= normalized.length) break;

    if (normalized[index] === "#") {
      const afterHash = normalized.slice(index + 1);
      const matchedKnown = knownTags.find((knownTag) => {
        if (!afterHash.startsWith(knownTag)) return false;
        const nextChar = afterHash[knownTag.length];
        return nextChar === undefined || /\s/.test(nextChar);
      });
      if (matchedKnown) {
        tokens.push({ kind: "tag", value: matchedKnown });
        index += 1 + matchedKnown.length;
        continue;
      }

      let end = index + 1;
      while (end < normalized.length && !/\s/.test(normalized[end]!)) {
        end += 1;
      }
      const tagValue = normalized.slice(index + 1, end);
      tokens.push(tagValue ? { kind: "tag", value: tagValue } : { kind: "anyTag" });
      index = end;
      continue;
    }

    let end = index;
    while (end < normalized.length && !/\s/.test(normalized[end]!)) {
      end += 1;
    }
    tokens.push({ kind: "text", value: normalized.slice(index, end) });
    index = end;
  }

  return tokens;
}

export function filterPosts(
  posts: PostResponse[],
  query: string,
  status: string,
  tag = "",
  gachaOnly = false,
): PostResponse[] {
  const knownTags = collectKnownNormalizedTags(posts);
  const tokens = parseSearchTokens(query, knownTags);
  const normalizedSelectedTag = normalizeSearchText(tag).trim();
  return posts.filter((post) => {
    if (gachaOnly && !post.prompt) return false;
    if (status !== "all" && post.status !== status) return false;
    if (
      normalizedSelectedTag &&
      !post.tags.some((value) => normalizeSearchText(value).trim() === normalizedSelectedTag)
    ) {
      return false;
    }
    if (tokens.length === 0) return true;

    const normalizedTags = post.tags.map((value) => normalizeSearchText(value).trim());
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
      if (token.kind === "anyTag") {
        return normalizedTags.length > 0;
      }
      if (token.kind === "tag") {
        return normalizedTags.some((value) => value === token.value);
      }
      return searchableFields.some((field) => field.includes(token.value));
    });
  });
}

export function getPostTags(posts: PostResponse[]): string[] {
  const tags = new Map<string, string>();
  for (const post of posts) {
    for (const tag of post.tags) {
      const label = tag.trim();
      const key = normalizeSearchText(label);
      if (key && !tags.has(key)) tags.set(key, label);
    }
  }
  return [...tags.values()].sort((a, b) => a.localeCompare(b, "ja"));
}

function getQuickFilterTags(posts: PostResponse[]): string[] {
  const counts = new Map<string, { label: string; count: number }>();
  for (const post of posts) {
    for (const tag of post.tags) {
      const label = tag.trim();
      const key = normalizeSearchText(label);
      if (!key) continue;
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { label, count: 1 });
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

export function PostGrid({
  posts,
  finishedId,
  onOpenPost,
}: {
  posts: PostResponse[];
  finishedId?: string;
  onOpenPost?: (id: string, trigger: HTMLButtonElement) => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);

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
            onOpen={onOpenPost ? (trigger) => onOpenPost(post.id, trigger) : undefined}
          />
        ))}
      </div>
    </>
  );
}

export function PostList() {
  const [state, setState] = useState<State>({ status: "loading" });
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const detailOpener = useRef<HTMLButtonElement | null>(null);
  const closeDetail = useCallback(() => {
    const opener = detailOpener.current;
    detailOpener.current = null;
    setSelectedPostId(null);
    // Safari does not always restore focus to a touch-opened dialog's trigger.
    window.requestAnimationFrame(() => {
      if (detailOpener.current) return;
      const target = opener?.isConnected ? opener : document.getElementById("gallery-search");
      target?.focus({ preventScroll: true });
    });
  }, []);
  // An edit can remove a search match; keep the open detail tied to the public list, not the filters.
  const selectedPost =
    state.status === "success" ? state.posts.find(({ id }) => id === selectedPostId) : undefined;
  useEffect(() => {
    if (state.status === "success" && selectedPostId && !selectedPost) closeDetail();
  }, [state.status, selectedPostId, selectedPost, closeDetail]);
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
    const nextSearch = buildGalleryFilterSearch(
      { query, status, tag, gachaOnly },
      window.location.search,
    );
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
    const onChallengeStarted = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const challenge = publicChallengeSchema.safeParse(event.detail);
      if (!challenge.success) return;
      const item = challenge.data;
      setChallenges((items) => [item, ...items.filter(({ id }) => id !== item.id)]);
      void refresh();
    };
    events.current = client;
    client.start();
    window.addEventListener(WEB_CHALLENGE_STARTED_EVENT, onChallengeStarted);
    return () => {
      window.removeEventListener(WEB_CHALLENGE_STARTED_EVENT, onChallengeStarted);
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
  const resolvedSelectedTag = useMemo(
    () => (tag.trim() ? (tags.find((item) => isSameNormalizedTag(tag, item)) ?? tag) : ""),
    [tags, tag],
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
                const isSelected = isSameNormalizedTag(tag, quickTag);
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
              <TagFilter tags={tags} selectedTag={resolvedSelectedTag} onChange={setTag} />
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
            <PostGrid
              posts={filtered}
              finishedId={finished?.post.id}
              onOpenPost={(id, trigger) => {
                detailOpener.current = trigger;
                setSelectedPostId(id);
              }}
            />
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
      {selectedPost && (
        <PostDetailModal
          key={selectedPost.id}
          post={selectedPost}
          onClose={closeDetail}
          onPostSaved={(post) => events.current?.acceptSavedPost(post)}
        />
      )}
    </main>
  );
}

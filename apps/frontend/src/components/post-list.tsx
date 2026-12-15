"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { PostResponse } from "@logeek/shared";
import { LiveUpdateStatus } from "@/components/live-update-status";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { PostEvents, type ConnectionStatus } from "@/lib/post-events";
import { getTagColor } from "@/lib/tag-colors";

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "success"; posts: PostResponse[] };

export type SortOrder = "new" | "old" | "name";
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
      (!term ||
        [post.title, post.comment, ...post.tags].some((text) =>
          text.toLocaleLowerCase().includes(term),
        )),
  );
}

export function sortPosts(posts: PostResponse[], sort: SortOrder): PostResponse[] {
  const copy = [...posts];
  if (sort === "old") {
    return copy.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  if (sort === "name") {
    return copy.sort((a, b) => a.title.localeCompare(b.title, "ja"));
  }
  return copy.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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

export function getTagCounts(posts: PostResponse[]): { tag: string; count: number }[] {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const post of posts) {
    const seenInPost = new Set<string>();
    for (const rawTag of post.tags) {
      const tag = rawTag.trim();
      const key = tag.toLocaleLowerCase();
      if (!tag || seenInPost.has(key)) continue;
      seenInPost.add(key);
      const existing = counts.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(key, { tag, count: 1 });
      }
    }
  }
  return [...counts.values()].sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "ja"),
  );
}

export function PostGrid({
  posts,
  indexLabels,
  liveStates,
  onTagClick,
}: {
  posts: PostResponse[];
  indexLabels?: Map<string, string>;
  liveStates?: Record<string, LivePostState>;
  onTagClick?: (tag: string) => void;
}) {
  const [selectedPost, setSelectedPost] = useState<PostResponse | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const seenRef = useRef<Set<string>>(new Set());
  const anchorRef = useRef<{ postId: string; top: number } | null>(null);
  const prevRectsRef = useRef<{
    scrollX: number;
    scrollY: number;
    rects: Map<string, DOMRect>;
  }>({ scrollX: 0, scrollY: 0, rects: new Map() });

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
    if (!grid) return;

    // Preserve scroll position / keyboard focus anchor on live updates
    const anchor = anchorRef.current;
    if (anchor) {
      const cardsForAnchor = grid.querySelectorAll<HTMLElement>("[data-post-id]");
      for (const card of cardsForAnchor) {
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

    const cards = Array.from(grid.querySelectorAll<HTMLElement>(".card"));
    const reduceMotion =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

    if (reduceMotion?.matches) {
      cards.forEach((el) => {
        el.classList.remove("motion-pending", "motion-in");
        const id = el.dataset.id;
        if (id) seenRef.current.add(id);
      });
      return;
    }

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const el = entry.target as HTMLElement;
            const id = el.dataset.id;
            if (id) seenRef.current.add(id);
            el.classList.remove("motion-pending");
            el.classList.add("motion-in");
            el.addEventListener("animationend", () => el.classList.remove("motion-in"), {
              once: true,
            });
            observer?.unobserve(el);
          }
        },
        { threshold: 0.12 },
      );
    }

    const { scrollX: prevScrollX, scrollY: prevScrollY, rects: previous } = prevRectsRef.current;
    const currentScrollX = window.scrollX;
    const currentScrollY = window.scrollY;

    cards.forEach((el, index) => {
      const id = el.dataset.id ?? "";
      const old = previous.get(id);
      const next = el.getBoundingClientRect();

      el.style.setProperty("--enter-x", index % 2 === 0 ? "-30px" : "30px");
      el.style.setProperty("--enter-delay", `${(index % 3) * 45}ms`);

      // Live newly created cards use .work-card-new entrance animation immediately without being hidden by motion-pending.
      if (el.dataset.liveState === "new") {
        if (id) seenRef.current.add(id);
        el.classList.remove("motion-pending", "motion-in");
        return;
      }

      if (old && seenRef.current.has(id) && typeof el.animate === "function") {
        const dx = old.left + prevScrollX - (next.left + currentScrollX);
        const dy = old.top + prevScrollY - (next.top + currentScrollY);
        if (
          (Math.abs(dx) > 1 || Math.abs(dy) > 1) &&
          next.top < window.innerHeight &&
          next.bottom > 0
        ) {
          el.animate([{ transform: `translate(${dx}px,${dy}px)` }, { transform: "none" }], {
            duration: 260,
            easing: "cubic-bezier(.22,.75,.25,1)",
          });
        }
      } else if (!seenRef.current.has(id) && observer) {
        el.classList.add("motion-pending");
        observer.observe(el);
      } else if (!observer) {
        if (id) seenRef.current.add(id);
      }
    });

    const handleReduceMotionChange = () => {
      if (!reduceMotion?.matches) return;
      observer?.disconnect();
      cards.forEach((el) => {
        el.classList.remove("motion-pending", "motion-in");
        const id = el.dataset.id;
        if (id) seenRef.current.add(id);
      });
    };

    reduceMotion?.addEventListener("change", handleReduceMotionChange);

    const nextRects = new Map<string, DOMRect>();
    cards.forEach((el) => {
      const id = el.dataset.id;
      if (id && !el.classList.contains("motion-pending") && el.getClientRects().length) {
        nextRects.set(id, el.getBoundingClientRect());
      }
    });
    prevRectsRef.current = {
      scrollX: currentScrollX,
      scrollY: currentScrollY,
      rects: nextRects,
    };

    return () => {
      observer?.disconnect();
      reduceMotion?.removeEventListener("change", handleReduceMotionChange);
      const latestRects = new Map<string, DOMRect>();
      cards.forEach((el) => {
        const id = el.dataset.id;
        if (id && !el.classList.contains("motion-pending") && el.getClientRects().length) {
          latestRects.set(id, el.getBoundingClientRect());
        }
      });
      prevRectsRef.current = {
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        rects: latestRects,
      };
    };
  }, [posts, captureAnchor]);

  return (
    <>
      <div className="cards" ref={gridRef}>
        {posts.map((post) => (
          <PostCard
            key={post.id}
            post={post}
            showDetail
            indexLabel={indexLabels?.get(post.id)}
            liveState={liveStates?.[post.id]}
            onOpen={() => setSelectedPost(post)}
            onTagClick={onTagClick}
          />
        ))}
      </div>
      {selectedPost && (
        <PostDetailModal
          post={selectedPost}
          onClose={() => setSelectedPost(null)}
          onTagSelect={onTagClick}
        />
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
  const [sort, setSort] = useState<SortOrder>("new");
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
    const params = new URLSearchParams(window.location.search);
    const requestedTag = params.get("tag");
    if (requestedTag) setTag(requestedTag);
  }, []);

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

  const tagCounts = useMemo(
    () => (state.status === "success" ? getTagCounts(state.posts) : []),
    [state],
  );

  const indexLabels = useMemo(() => {
    const map = new Map<string, string>();
    if (state.status !== "success") return map;
    const chronological = [...state.posts].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
    chronological.forEach((post, index) => {
      map.set(post.id, `#${String(index + 1).padStart(3, "0")}`);
    });
    return map;
  }, [state]);

  const filtered = useMemo(() => {
    if (state.status !== "success") return [];
    return sortPosts(filterPosts(state.posts, query, status, tag), sort);
  }, [state, query, status, tag, sort]);

  const totalCount = state.status === "success" ? state.posts.length : 0;

  const resetFilters = () => {
    setQuery("");
    setTag("");
    setStatus("all");
    setSort("new");
  };

  return (
    <main id="main-content" className="wrap">
      <div className="pagehead">
        <h1>
          作品一覧{" "}
          {state.status === "success" && (
            <span className="number" aria-live="polite">
              {filtered.length}件
            </span>
          )}
        </h1>
        <div className="pagehead-meta">
          <LiveUpdateStatus status={connectionStatus} />
          <span className="note">LoGeek Gallery</span>
        </div>
      </div>

      <div className="workspace">
        <aside className="side" aria-label="絞り込み">
          <div className="sidehead">
            絞り込み
            <button type="button" className="reset" onClick={resetFilters}>
              リセット
            </button>
          </div>
          <label className="search">
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              aria-hidden="true"
            >
              <circle cx="10.5" cy="10.5" r="6.5" />
              <path d="m16 16 5 5" />
            </svg>
            <input
              id="gallery-search"
              type="search"
              aria-label="作品を検索"
              placeholder="作品名・技術タグ"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <h2>技術タグ</h2>
          <div className="techlist">
            <button
              type="button"
              className={`tech ${tag === "" ? "active" : ""}`}
              aria-pressed={tag === ""}
              onClick={() => setTag("")}
            >
              <span className="dot" style={{ "--tagcolor": "#a4acb7" } as CSSProperties} />
              すべての技術
              <span className="cnt">{totalCount}</span>
            </button>
            {tagCounts.map((item) => {
              const isSelected = tag.toLocaleLowerCase() === item.tag.toLocaleLowerCase();
              return (
                <button
                  key={item.tag}
                  type="button"
                  className={`tech ${isSelected ? "active" : ""}`}
                  aria-pressed={isSelected}
                  onClick={() => setTag(item.tag)}
                >
                  <span
                    className="dot"
                    style={{ "--tagcolor": getTagColor(item.tag) } as CSSProperties}
                  />
                  {item.tag}
                  <span className="cnt">{item.count}</span>
                </button>
              );
            })}
          </div>
          <p className="smallnote">技術タグから関連する作品を探せます。</p>
        </aside>

        <section id="works" aria-label="作品一覧">
          <div className="toolbar">
            <div className="tabs" role="group" aria-label="公開状態">
              <button
                type="button"
                className={`tab ${status === "all" ? "active" : ""}`}
                aria-pressed={status === "all"}
                onClick={() => setStatus("all")}
              >
                すべて
              </button>
              <button
                type="button"
                className={`tab ${status === "published" ? "active" : ""}`}
                aria-pressed={status === "published"}
                onClick={() => setStatus("published")}
              >
                公開中
              </button>
              <button
                type="button"
                className={`tab ${status === "wip" ? "active" : ""}`}
                aria-pressed={status === "wip"}
                onClick={() => setStatus("wip")}
              >
                開発中
              </button>
            </div>
            <label className="sort">
              <span>並べ替え</span>
              <select
                id="gallery-sort"
                aria-label="並べ替え"
                value={sort}
                onChange={(event) => setSort(event.target.value as SortOrder)}
              >
                <option value="new">新着順</option>
                <option value="old">古い順</option>
                <option value="name">作品名順</option>
              </select>
            </label>
          </div>

          {state.status === "loading" && (
            <div className="empty" role="status">
              作品を読み込んでいます...
            </div>
          )}

          {state.status === "error" && (
            <div className="empty" role="alert">
              <p>作品を読み込めませんでした。時間をおいてもう一度お試しください。</p>
              <button
                type="button"
                className="retry-button"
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
                indexLabels={indexLabels}
                liveStates={liveStates}
                onTagClick={(selectedTag) => setTag(selectedTag)}
              />
            ) : (
              <div className="empty">
                {state.posts.length
                  ? "条件に一致する作品はありません。"
                  : "作品はまだありません。"}
              </div>
            ))}
        </section>
      </div>
    </main>
  );
}

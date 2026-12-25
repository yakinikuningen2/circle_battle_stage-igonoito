"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChallengeRail } from "./challenge-rail";
import { publicChallengeSchema, type PublicChallenge, type PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { TagFilter } from "@/components/tag-filter";
import { OPEN_LOG_GACHA_EVENT } from "./log-gacha";
import {
  buildGalleryFilterSearch,
  GALLERY_RESET_EVENT,
  isSameNormalizedTag,
  normalizeGallerySearchText,
  normalizeGalleryText,
  parseGalleryFilterSearch,
  type GalleryTagMatch,
} from "@/lib/gallery-filters";
import { PostEvents, WEB_CHALLENGE_STARTED_EVENT } from "@/lib/post-events";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

export {
  buildGalleryFilterSearch,
  GALLERY_RESET_EVENT,
  isSameNormalizedTag,
  parseGalleryFilterSearch,
  type GalleryFilterState,
} from "@/lib/gallery-filters";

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
      const normalized = normalizeGallerySearchText(rawTag);
      if (normalized) unique.add(normalized);
    }
  }
  // 空白を含む複合タグ（Tailwind CSS 等）を短い単語より先に照合するため長い順に並べる
  return [...unique].sort((a, b) => b.length - a.length);
}

function parseSearchTokens(query: string, knownTags: readonly string[]): SearchToken[] {
  const normalized = normalizeGallerySearchText(query);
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
  tags: readonly string[] = [],
  gachaOnly = false,
  match: GalleryTagMatch = "all",
): PostResponse[] {
  const knownTags = collectKnownNormalizedTags(posts);
  const tokens = parseSearchTokens(query, knownTags);
  const selected = tags.map((tag) => normalizeGallerySearchText(tag)).filter(Boolean);
  return posts.filter((post) => {
    if (gachaOnly && !post.prompt) return false;
    if (status !== "all" && post.status !== status) return false;
    const normalizedTags = post.tags.map((value) => normalizeGallerySearchText(value));
    if (selected.length > 0) {
      const matches = (tag: string) => normalizedTags.includes(tag);
      if (!(match === "any" ? selected.some(matches) : selected.every(matches))) return false;
    }
    if (tokens.length === 0) return true;

    const searchableFields = [
      post.title,
      post.author?.displayName ?? "",
      extractUrlHandle(post.author?.githubUrl),
      extractUrlHandle(post.author?.xUrl),
      ...post.tags,
    ]
      .filter(Boolean)
      .map(normalizeGallerySearchText);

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
      const key = normalizeGalleryText(label);
      if (key && !tags.has(key)) tags.set(key, label);
    }
  }
  return [...tags.values()].sort((a, b) => a.localeCompare(b, "ja"));
}

let showedGallery = false;

function revealInitialGallery(grid: HTMLDivElement | null) {
  if (!grid || showedGallery) return;
  showedGallery = true;
  if (
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
    typeof grid.animate === "function"
  ) {
    grid.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: "ease-out" });
  }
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
  return (
    <div ref={revealInitialGallery} className="works-grid">
      <svg
        className="works-spine"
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
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [match, setMatch] = useState<GalleryTagMatch>("all");
  const [filtersReady, setFiltersReady] = useState(false);
  const [challenges, setChallenges] = useState<PublicChallenge[]>([]);
  const [completions, setCompletions] = useState<{ id: string; post: PostResponse }[]>([]);
  const finished = completions[0] ?? null;
  const [syncFailed, setSyncFailed] = useState(false);
  const retry = useRef<() => void>(() => {});
  const clearConditions = useCallback(() => {
    setQuery("");
    setSelectedTags([]);
    setMatch("all");
    setStatus("all");
  }, []);
  const resetFilters = useCallback(() => {
    setGachaOnly(false);
    clearConditions();
  }, [clearConditions]);

  useEffect(() => {
    const syncFromLocation = () => {
      const parsed = parseGalleryFilterSearch(window.location.search);
      setQuery(parsed.query);
      setStatus(parsed.status);
      setSelectedTags(parsed.tags);
      setMatch(parsed.match);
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
      { query, status, tags: selectedTags, match, gachaOnly },
      window.location.search,
    );
    if (window.location.search !== nextSearch) {
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${nextSearch}${window.location.hash}`,
      );
    }
  }, [filtersReady, query, status, selectedTags, match, gachaOnly]);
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
      state.status === "success"
        ? filterPosts(state.posts, query, status, selectedTags, gachaOnly, match)
        : [],
    [state, query, status, selectedTags, gachaOnly, match],
  );
  const tags = useMemo(() => (state.status === "success" ? getPostTags(state.posts) : []), [state]);
  const displayedTags = selectedTags.map(
    (tag) => tags.find((candidate) => isSameNormalizedTag(tag, candidate)) ?? tag,
  );
  const hasFilters = Boolean(query.trim() || selectedTags.length || status !== "all");
  const total =
    state.status !== "success"
      ? 0
      : gachaOnly
        ? state.posts.filter((post) => post.prompt).length
        : state.posts.length;

  return (
    <main id="main-content" className="shell gallery-home flex-1 pb-12 flex flex-col">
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

            {gachaOnly ? (
              <button
                type="button"
                className="gallery-gacha-open"
                aria-haspopup="dialog"
                onClick={(event) =>
                  window.dispatchEvent(
                    new CustomEvent(OPEN_LOG_GACHA_EVENT, { detail: event.currentTarget }),
                  )
                }
              >
                お題ガシャを開く
              </button>
            ) : (
              hasFilters && (
                <button type="button" className="orbital-reset-btn" onClick={clearConditions}>
                  条件をリセット
                </button>
              )
            )}
          </div>
        </div>
        {state.status === "success" && (tags.length > 0 || displayedTags.length > 0) && (
          <TagFilter
            tags={tags}
            selectedTags={displayedTags}
            onChange={setSelectedTags}
            match={match}
            onMatchChange={setMatch}
          />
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
          お題ガシャ作品
        </button>
      </div>

      <section id="works" aria-label="作品一覧">
        <p className="orbital-count gallery-result-count" aria-live="polite">
          {state.status === "success" &&
            (filtered.length === total ? `${total}件` : `${total}件中 ${filtered.length}件`)}
        </p>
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
                {!state.posts.length
                  ? "作品はまだありません。"
                  : gachaOnly && !total
                    ? "お題ガシャ作品はまだありません。"
                    : "条件に合う作品がありません。"}
              </p>
              {hasFilters && total > 0 && (
                <>
                  <p className="gallery-empty-hint">
                    {query.trim()
                      ? "作品名の一部で検索するか、絞り込みを解除してください。"
                      : selectedTags.length
                        ? "選んだタグを減らすか、公開状態を見直してください。"
                        : "公開状態を「すべて」にすると、開発中と公開中の作品を表示できます。"}
                  </p>
                  <button type="button" onClick={clearConditions}>
                    {gachaOnly ? "絞り込みを解除" : "条件をリセット"}
                  </button>
                </>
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

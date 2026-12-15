"use client";
import { useEffect, useMemo, useState } from "react";
import { galleryPosts } from "@/lib/gallery-data";
import { PostCard } from "@/components/post-card";

export function Gallery() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [sort, setSort] = useState("new");
  const [tags, setTags] = useState<string[]>([]);
  const [ready, setReady] = useState(false);
  const availableTags = useMemo(
    () =>
      Array.from(new Set(galleryPosts.flatMap((p) => p.tags))).sort((a, b) => a.localeCompare(b)),
    [],
  );
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setQuery(params.get("q") || "");
    const requestedStatus = params.get("status");
    const requestedSort = params.get("sort");
    setStatus(
      requestedStatus === "wip" || requestedStatus === "published" ? requestedStatus : "all",
    );
    setSort(
      requestedSort && ["new", "old", "likes", "comments", "updated"].includes(requestedSort)
        ? requestedSort
        : "new",
    );
    setTags(params.getAll("tag"));
    setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (status !== "all") params.set("status", status);
    if (sort !== "new") params.set("sort", sort);
    tags.forEach((tag) => params.append("tag", tag));
    const suffix = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${suffix ? `?${suffix}` : ""}${window.location.hash}`,
    );
  }, [query, status, sort, tags, ready]);
  const posts = useMemo(() => {
    const word = query.trim().toLocaleLowerCase();
    return galleryPosts
      .filter(
        (p) =>
          (!word ||
            [p.title, p.comment, p.author.name, ...p.tags].some((v) =>
              v.toLocaleLowerCase().includes(word),
            )) &&
          (status === "all" || p.status === status) &&
          tags.every((tag) => p.tags.includes(tag)),
      )
      .sort((a, b) =>
        sort === "old"
          ? a.createdAt.localeCompare(b.createdAt)
          : sort === "likes"
            ? b.likes - a.likes
            : sort === "comments"
              ? b.comments - a.comments
              : sort === "updated"
                ? b.updatedAt.localeCompare(a.updatedAt)
                : b.createdAt.localeCompare(a.createdAt),
      );
  }, [query, status, sort, tags]);
  const clear = () => {
    setQuery("");
    setStatus("all");
    setTags([]);
    setSort("new");
  };
  return (
    <main id="main-content" className="shell page">
      <div className="page-heading">
        <div>
          <h1>作品一覧</h1>
          <p>サークルメンバーの作品</p>
        </div>
        <span className="demo-label">サンプルデータ</span>
      </div>
      <p className="demo-notice">
        作品・作者・反応は表示確認用のデータです。作品登録はDiscordから行う予定です。
      </p>
      <section className="filters" aria-label="作品を探す">
        <div className="filter-row">
          <label className="search-label" htmlFor="search">
            検索
          </label>
          <input
            id="search"
            type="search"
            placeholder="作品名、作者、コメント、タグを検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label htmlFor="status" className="sr-only">
            開発ステータス
          </label>
          <select id="status" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="all">すべての状態</option>
            <option value="wip">開発中</option>
            <option value="published">公開済み</option>
          </select>
          <label htmlFor="sort" className="sr-only">
            並べ替え
          </label>
          <select id="sort" value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="new">新着順</option>
            <option value="old">古い順</option>
            <option value="likes">いいね数順</option>
            <option value="comments">コメント数順</option>
            <option value="updated">更新順</option>
          </select>
        </div>
        <details className="tag-filter">
          <summary>タグで絞り込む {tags.length > 0 && `(${tags.length})`}</summary>
          <div className="tag-options">
            {availableTags.map((tag) => (
              <label key={tag}>
                <input
                  type="checkbox"
                  checked={tags.includes(tag)}
                  onChange={(e) =>
                    setTags(e.target.checked ? [...tags, tag] : tags.filter((t) => t !== tag))
                  }
                />
                {tag}
              </label>
            ))}
          </div>
        </details>
        {(query || status !== "all" || tags.length > 0 || sort !== "new") && (
          <div className="active-filters">
            <span>選択中:</span>
            {query && (
              <button type="button" onClick={() => setQuery("")}>
                検索: {query} ×
              </button>
            )}
            {status !== "all" && (
              <button type="button" onClick={() => setStatus("all")}>
                {status === "wip" ? "開発中" : "公開済み"} ×
              </button>
            )}
            {tags.map((tag) => (
              <button
                type="button"
                key={tag}
                onClick={() => setTags(tags.filter((t) => t !== tag))}
              >
                #{tag} ×
              </button>
            ))}
            {sort !== "new" && (
              <button type="button" onClick={() => setSort("new")}>
                並べ替え ×
              </button>
            )}
            <button type="button" onClick={clear}>
              すべて解除
            </button>
          </div>
        )}
      </section>
      <div className="results-heading">
        <h2>作品</h2>
        <span>{posts.length}件</span>
      </div>
      {posts.length ? (
        <div className="work-grid">
          {posts.map((post, index) => (
            <PostCard
              key={post.id}
              index={index}
              post={{
                ...post,
                author: { displayName: post.author.name, githubUrl: null, xUrl: null },
              }}
            />
          ))}
        </div>
      ) : (
        <div className="empty">
          <p>該当する作品がありません。</p>
          <button type="button" onClick={clear}>
            条件を解除する
          </button>
        </div>
      )}
    </main>
  );
}

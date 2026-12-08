"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { galleryPosts, type GalleryPost } from "@/lib/gallery-data";

const date = (value: string) =>
  new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "Asia/Tokyo",
  }).format(new Date(value));
export function WorkCard({ post }: { post: GalleryPost }) {
  return (
    <article className="work-card">
      <Link
        href={`/posts/${post.id}`}
        className="media-placeholder"
        aria-label={`${post.title}の詳細を見る`}
      >
        <span>画像なし</span>
      </Link>
      <div className="work-body">
        <div className="work-top">
          <span className="status">{post.status === "wip" ? "開発中" : "公開済み"}</span>
          <time dateTime={post.createdAt}>{date(post.createdAt)}</time>
        </div>
        <h2>
          <Link href={`/posts/${post.id}`}>{post.title}</Link>
        </h2>
        <Link className="author" href={`/members/${post.author.id}`}>
          <span className="avatar">{post.author.name.slice(0, 1)}</span>
          {post.author.name}
        </Link>
        <p className="excerpt">{post.comment || "コメントはありません。"}</p>
        <div className="tags">
          {post.tags.slice(0, 3).map((tag) => (
            <a key={tag} href={`/?tag=${encodeURIComponent(tag)}`}>
              #{tag}
            </a>
          ))}
          {post.tags.length > 3 && <span>+{post.tags.length - 3}</span>}
        </div>
        <div className="card-bottom">
          <span>
            ♡ {post.likes} コメント {post.comments}
          </span>
          <Link href={`/posts/${post.id}`}>詳細を見る →</Link>
        </div>
      </div>
    </article>
  );
}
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
    setStatus(params.get("status") || "all");
    setSort(params.get("sort") || "new");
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
            {query && <button onClick={() => setQuery("")}>検索: {query} ×</button>}
            {status !== "all" && (
              <button onClick={() => setStatus("all")}>
                {status === "wip" ? "開発中" : "公開済み"} ×
              </button>
            )}
            {tags.map((tag) => (
              <button key={tag} onClick={() => setTags(tags.filter((t) => t !== tag))}>
                #{tag} ×
              </button>
            ))}
            {sort !== "new" && <button onClick={() => setSort("new")}>並べ替え ×</button>}
            <button onClick={clear}>すべて解除</button>
          </div>
        )}
      </section>
      <div className="results-heading">
        <h2>作品</h2>
        <span>{posts.length}件</span>
      </div>
      {posts.length ? (
        <div className="work-grid">
          {posts.map((post) => (
            <WorkCard key={post.id} post={post} />
          ))}
        </div>
      ) : (
        <div className="empty">
          <p>該当する作品がありません。</p>
          <button onClick={clear}>条件を解除する</button>
        </div>
      )}
    </main>
  );
}

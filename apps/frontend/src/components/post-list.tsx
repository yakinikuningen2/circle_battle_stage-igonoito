"use client";
import { useEffect, useState } from "react";
import type { PostResponse } from "@logeek/shared";
import { PostCard } from "@/components/post-card";
import { PostDetailModal } from "@/components/post-detail-modal";
import { HomeIntro } from "@/components/home-intro";
import { fetchPosts } from "@/lib/api-client";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };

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
  return (
    <main id="main-content" className="shell page">
      <HomeIntro posts={state.status === "success" ? state.posts : undefined} />
      <section id="works" aria-labelledby="works-title">
        <div className="results-heading">
          <h2 id="works-title">作品一覧</h2>
          {state.status === "success" && <span>{state.posts.length}件</span>}
        </div>
        <p className="works-description">サークルメンバーの作品を新着順に紹介します。</p>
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
          (state.posts.length ? (
            <PostGrid posts={state.posts} />
          ) : (
            <div className="empty">作品はまだありません。</div>
          ))}
      </section>
    </main>
  );
}

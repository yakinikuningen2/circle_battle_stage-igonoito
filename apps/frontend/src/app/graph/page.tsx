"use client";

import { useEffect, useMemo, useState, type CSSProperties } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { PostResponse } from "@logeek/shared";
import { getTagCounts } from "@/components/post-list";
import { PostEvents } from "@/lib/post-events";
import { getTagColor } from "@/lib/tag-colors";

type State =
  | { status: "loading" }
  | { status: "error" }
  | { status: "success"; posts: PostResponse[] };

export default function GraphPage() {
  const [state, setState] = useState<State>({ status: "loading" });
  const router = useRouter();

  useEffect(() => {
    const client = new PostEvents(setState);
    client.start();
    return () => {
      client.stop();
    };
  }, []);

  const tagCounts = useMemo(
    () => (state.status === "success" ? getTagCounts(state.posts) : []),
    [state],
  );

  const totalPosts = state.status === "success" ? state.posts.length : 0;

  return (
    <main id="main-content" className="wrap">
      <div className="pagehead">
        <h1>技術マップ</h1>
        <span className="note">LoGeek Gallery</span>
      </div>

      <section className="graph" aria-label="技術タグの利用状況">
        <div className="graphhead">
          <h2>技術タグの利用状況</h2>
          <Link className="reset" href="/">
            作品一覧へ →
          </Link>
        </div>

        {state.status === "loading" && (
          <p className="muted" role="status">
            技術データを読み込んでいます...
          </p>
        )}

        {state.status === "error" && (
          <p className="muted" role="alert">
            データを読み込めませんでした。時間をおいてもう一度お試しください。
          </p>
        )}

        {state.status === "success" &&
          (tagCounts.length ? (
            <div>
              {tagCounts.map((item) => {
                const percentage = totalPosts > 0 ? (100 * item.count) / totalPosts : 0;
                return (
                  <div key={item.tag} className="graphrow">
                    <button
                      type="button"
                      className="tag"
                      style={{ "--tagcolor": getTagColor(item.tag) } as CSSProperties}
                      onClick={() => router.push(`/?tag=${encodeURIComponent(item.tag)}`)}
                    >
                      {item.tag}
                    </button>
                    <div className="bar" aria-hidden="true">
                      <i style={{ width: `${percentage}%` }} />
                    </div>
                    <span className="cnt">{item.count}件</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="muted">登録されている技術タグはまだありません。</p>
          ))}
      </section>
    </main>
  );
}

import Link from "next/link";
import { useEffect, useState } from "react";
import type { PostResponse, PublicChallenge } from "@logeek/shared";

function Avatar({ item }: { item: PublicChallenge }) {
  const [failed, setFailed] = useState(false);
  if (failed || !process.env.NEXT_PUBLIC_API_URL)
    return (
      <span className="challenge-initial" aria-hidden>
        {Array.from(item.displayName)[0]}
      </span>
    );
  return (
    // The gallery API resolves only active avatars, so avoid a persistent image cache.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={
        new URL("/api/activity/challenges/" + item.id + "/avatar", process.env.NEXT_PUBLIC_API_URL)
          .href
      }
      alt=""
      width={30}
      height={30}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

export function elapsed(start: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(start)) / 60000));
  return minutes < 1
    ? "開始直後"
    : (minutes >= 60 ? Math.floor(minutes / 60) + "時間" : "") + (minutes % 60) + "分経過";
}
const date = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function ChallengeRail({
  items,
  finished,
}: {
  items: PublicChallenge[];
  finished: { id: string; post: PostResponse } | null;
}) {
  const [visible, setVisible] = useState(12);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!items.length) return;
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [items.length]);
  if (!items.length && !finished) return null;
  return (
    <section className="challenge-rail" aria-label="ガチャの挑戦">
      {finished && (
        <div role="status" key={finished.id}>
          <Link
            href={"/posts/" + finished.post.id}
            className="challenge-finished"
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return;
              }
              // 戻り遷移の履歴整合性と一覧の絞り込み状態（referrer）を保つためブラウザ標準遷移を使う
              event.preventDefault();
              window.location.assign("/posts/" + finished.post.id);
            }}
          >
            🎉 挑戦完了 「{finished.post.title}」をギャラリーで見る →
          </Link>
        </div>
      )}
      {items.length > 0 && (
        <>
          <h2>
            開発中の挑戦 <span>{items.length}件</span>
          </h2>
          <div className="challenge-track" tabIndex={0} role="list" aria-label="開発中の挑戦一覧">
            {items.slice(0, visible).map((item) => (
              <div role="listitem" className="challenge-item" key={item.id}>
                <header>
                  <Avatar item={item} />
                  <strong>{item.displayName}</strong>
                  <span>開発中 · {elapsed(item.startedAt, now)}</span>
                </header>
                <p>
                  <span aria-label="テーマ">{item.theme}</span> ×{" "}
                  <span aria-label="制作形式">{item.format}</span> ×{" "}
                  <span aria-label="特殊条件">{item.rule}</span>
                </p>
                <time dateTime={item.startedAt}>
                  {date.format(new Date(item.startedAt))} 開始（日本時間）
                </time>
              </div>
            ))}
            {visible < items.length && (
              <button type="button" onClick={() => setVisible((n) => n + 12)}>
                さらに表示
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

"use client";

import Link from "next/link";

export default function PostDetailError({ reset }: { reset: () => void }) {
  return (
    <main id="main-content" className="shell detail-page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      <div className="empty" role="alert">
        <p>作品を読み込めませんでした。</p>
        <button type="button" onClick={reset}>
          再読み込み
        </button>
      </div>
    </main>
  );
}

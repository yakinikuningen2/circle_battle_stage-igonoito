"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { startTransition } from "react";

export default function PostDetailError({ reset }: { reset: () => void }) {
  const router = useRouter();

  return (
    <main id="main-content" className="shell detail-page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      <div className="empty" role="alert">
        <p>作品を読み込めませんでした。</p>
        <button
          type="button"
          onClick={() => {
            startTransition(() => {
              router.refresh();
              reset();
            });
          }}
        >
          再読み込み
        </button>
      </div>
    </main>
  );
}

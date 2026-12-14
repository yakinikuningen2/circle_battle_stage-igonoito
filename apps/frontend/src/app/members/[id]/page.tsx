import Link from "next/link";

export default function MemberPage() {
  return (
    <main id="main-content" className="shell page">
      <Link className="back-link" href="/">
        ← 作品一覧
      </Link>
      <h1>作者プロフィール</h1>
      <p className="muted">作者プロフィールは準備中です。</p>
    </main>
  );
}

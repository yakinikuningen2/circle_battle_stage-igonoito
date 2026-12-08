import Link from "next/link";
export default function GraphPage() {
  return (
    <main id="main-content" className="shell page">
      <h1>技術マップ</h1>
      <p className="muted">技術マップは準備中です。</p>
      <Link className="back-link" href="/">
        作品一覧へ戻る
      </Link>
    </main>
  );
}

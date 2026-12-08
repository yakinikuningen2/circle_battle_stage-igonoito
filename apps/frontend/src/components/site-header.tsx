"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

export function SiteHeader() {
  const pathname = usePathname();
  return (
    <header className="site-header">
      <div className="shell header-inner">
        <Link className="brand" href="/">
          LoGeek <span>Gallery</span>
        </Link>
        <nav aria-label="メインナビゲーション">
          <Link href="/" aria-current={pathname === "/" ? "page" : undefined}>
            作品一覧
          </Link>
          <Link href="/graph" aria-current={pathname === "/graph" ? "page" : undefined}>
            技術マップ
          </Link>
          <span className="nav-unavailable">
            検索 <small>準備中</small>
          </span>
        </nav>
        <div className="header-actions">
          <span>
            通知 <small>準備中</small>
          </span>
          <span>
            ログイン <small>準備中</small>
          </span>
        </div>
      </div>
    </header>
  );
}

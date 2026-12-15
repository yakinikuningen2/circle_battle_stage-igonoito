"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

export function SiteHeader() {
  const pathname = usePathname();
  return (
    <header className="site-header">
      <div className="shell header-inner">
        <Link className="brand" href="/">
          <svg width="24" height="24" viewBox="0 0 28 28" fill="none" aria-hidden="true">
            <circle
              cx="14"
              cy="14"
              r="11"
              stroke="#38BDF8"
              strokeWidth="1.5"
              strokeDasharray="3 3"
            />
            <circle cx="14" cy="14" r="4" fill="#FF5E3A" />
          </svg>
          <span>LoGeek</span>
        </Link>
        <nav className="header-nav" aria-label="メインナビゲーション">
          <Link href="/" aria-current={pathname === "/" ? "page" : undefined}>
            作品一覧
          </Link>
          <Link href="/graph" aria-current={pathname === "/graph" ? "page" : undefined}>
            技術マップ
          </Link>
        </nav>
      </div>
    </header>
  );
}

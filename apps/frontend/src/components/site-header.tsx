"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { GALLERY_RESET_EVENT } from "@/lib/gallery-filters";
import { DiscordAccount } from "./discord-account";

export function SiteHeader() {
  const pathname = usePathname();
  const handleHomeReset = () => {
    if (pathname === "/") {
      window.dispatchEvent(new Event(GALLERY_RESET_EVENT));
    }
  };

  return (
    <header className="site-header">
      <div className="shell header-inner">
        <Link className="brand" href="/" onClick={handleHomeReset}>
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
          <span>LOG</span>
        </Link>
        <nav className="header-nav" aria-label="メインナビゲーション">
          <Link
            href="/"
            aria-current={pathname === "/" ? "page" : undefined}
            onClick={handleHomeReset}
          >
            作品一覧
          </Link>
          <DiscordAccount pathname={pathname} />
        </nav>
      </div>
    </header>
  );
}

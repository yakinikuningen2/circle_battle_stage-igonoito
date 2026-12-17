"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { GALLERY_RESET_EVENT } from "@/lib/gallery-filters";
import { WEB_CHALLENGE_STARTED_EVENT } from "@/lib/post-events";
import { DiscordAccount } from "./discord-account";
import { LogGacha } from "./log-gacha";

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
          <span className="brand-mark" aria-hidden="true" />
          <span>LOG</span>
        </Link>
        <DiscordAccount
          pathname={pathname}
          renderNav={(signedIn, onAuthRejected) => (
            <nav className="header-nav" aria-label="メインナビゲーション">
              <Link
                className="header-nav-item"
                href="/"
                aria-current={pathname === "/" ? "page" : undefined}
                onClick={handleHomeReset}
              >
                作品一覧
              </Link>
              {signedIn && (
                <LogGacha
                  onAuthRejected={onAuthRejected}
                  onStarted={(challenge) => {
                    window.dispatchEvent(
                      new CustomEvent(WEB_CHALLENGE_STARTED_EVENT, { detail: challenge }),
                    );
                  }}
                />
              )}
              <Link
                className="header-nav-item"
                href="/graph"
                prefetch={false}
                aria-current={pathname === "/graph" ? "page" : undefined}
              >
                技術マップ
              </Link>
            </nav>
          )}
        />
      </div>
    </header>
  );
}

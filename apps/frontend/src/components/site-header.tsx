"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRegisterDialog } from "@/components/register-dialog-provider";

export function SiteHeader() {
  const pathname = usePathname();
  const { openRegisterDialog } = useRegisterDialog();

  return (
    <header className="site-header">
      <div className="top">
        <Link className="brand" href="/">
          <span className="mark" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
          </span>
          LoGeek
        </Link>
        <nav className="nav" aria-label="メインナビゲーション">
          <Link
            href="/"
            className={pathname === "/" ? "active" : undefined}
            aria-current={pathname === "/" ? "page" : undefined}
          >
            作品一覧
          </Link>
          <Link
            href="/graph"
            className={pathname === "/graph" ? "active" : undefined}
            aria-current={pathname === "/graph" ? "page" : undefined}
          >
            技術マップ
          </Link>
        </nav>
        <button type="button" className="register" onClick={openRegisterDialog}>
          ＋ 作品を登録
        </button>
      </div>
    </header>
  );
}

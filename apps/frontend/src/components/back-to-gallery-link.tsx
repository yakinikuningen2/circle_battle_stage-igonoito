"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { GALLERY_SEARCH_STORAGE_KEY } from "@/lib/gallery-filters";

export function BackToGalleryLink() {
  const [href, setHref] = useState("/");

  useEffect(() => {
    try {
      const savedSearch = window.sessionStorage.getItem(GALLERY_SEARCH_STORAGE_KEY);
      if (savedSearch && savedSearch.startsWith("?")) {
        setHref(`/${savedSearch}`);
      }
    } catch {
      // sessionStorage が参照できない場合は一覧ルートへ戻す
    }
  }, []);

  return (
    <Link className="back-link" href={href}>
      ← 作品一覧
    </Link>
  );
}

"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { resolveBackToGalleryHref } from "@/lib/gallery-filters";

export function BackToGalleryLink() {
  const [href, setHref] = useState("/");

  useEffect(() => {
    setHref(resolveBackToGalleryHref(document.referrer, window.location.origin));
  }, []);

  return (
    <Link className="back-link" href={href}>
      ← 作品一覧
    </Link>
  );
}

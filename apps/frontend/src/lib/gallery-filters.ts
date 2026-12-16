export const GALLERY_RESET_EVENT = "logeek:reset-gallery";

const MANAGED_FILTER_KEYS = ["q", "status", "tag", "gacha"] as const;

export interface GalleryFilterState {
  query: string;
  status: "all" | "published" | "wip";
  tag: string;
  gachaOnly: boolean;
}

export function parseGalleryFilterSearch(search: string): GalleryFilterState {
  const params = new URLSearchParams(search);
  const rawStatus = params.get("status");
  return {
    query: params.get("q") ?? "",
    status: rawStatus === "published" || rawStatus === "wip" ? rawStatus : "all",
    tag: params.get("tag") ?? "",
    gachaOnly: params.get("gacha") === "1",
  };
}

export function buildGalleryFilterSearch(filters: GalleryFilterState, existingSearch = ""): string {
  const params = new URLSearchParams(existingSearch);
  for (const key of MANAGED_FILTER_KEYS) {
    params.delete(key);
  }
  if (filters.query.trim()) params.set("q", filters.query);
  if (filters.status !== "all") params.set("status", filters.status);
  if (filters.tag) params.set("tag", filters.tag);
  if (filters.gachaOnly) params.set("gacha", "1");
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

export function resolveBackToGalleryHref(referrer: string, currentOrigin: string): string {
  if (!referrer || !currentOrigin) return "/";
  try {
    const refUrl = new URL(referrer);
    if (refUrl.origin !== currentOrigin || refUrl.pathname !== "/") {
      return "/";
    }
    return refUrl.search ? `/${refUrl.search}` : "/";
  } catch {
    return "/";
  }
}

export function navigateOnPrimaryClick(
  event: {
    button: number;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    preventDefault: () => void;
  },
  path: string,
  beforeNavigate?: () => void,
): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  event.preventDefault();
  beforeNavigate?.();
  // vinext の SPA 履歴制御で一覧エントリが飛ばされる問題と referrer 欠落を防ぐため標準遷移を使う
  window.location.assign(path);
}

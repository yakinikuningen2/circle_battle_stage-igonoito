export const GALLERY_RESET_EVENT = "logeek:reset-gallery";

const MANAGED_FILTER_KEYS = ["q", "status", "tag", "match", "gacha"] as const;

export type GalleryTagMatch = "all" | "any";

export function normalizeGalleryText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("ja");
}

export function normalizeGallerySearchText(value: string): string {
  return normalizeGalleryText(value).trim().replace(/\s+/g, " ");
}

export interface ClickModifierState {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function isUnmodifiedPrimaryClick(event: ClickModifierState): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function isSameNormalizedTag(left: string, right: string): boolean {
  const key = normalizeGalleryText(left).trim();
  return key !== "" && key === normalizeGalleryText(right).trim();
}

function uniqueGalleryTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  return tags
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = normalizeGalleryText(tag);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export interface GalleryFilterState {
  query: string;
  status: "all" | "published" | "wip";
  tags: string[];
  match: GalleryTagMatch;
  gachaOnly: boolean;
}

export function parseGalleryFilterSearch(search: string): GalleryFilterState {
  const params = new URLSearchParams(search);
  const rawStatus = params.get("status");
  return {
    query: params.get("q") ?? "",
    status: rawStatus === "published" || rawStatus === "wip" ? rawStatus : "all",
    tags: uniqueGalleryTags(params.getAll("tag")),
    match: params.get("match") === "any" ? "any" : "all",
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
  uniqueGalleryTags(filters.tags).forEach((tag) => params.append("tag", tag));
  if (filters.match === "any") params.set("match", "any");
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
  event: ClickModifierState & {
    preventDefault: () => void;
  },
  path: string,
  beforeNavigate?: () => void,
): void {
  if (!isUnmodifiedPrimaryClick(event)) {
    return;
  }
  event.preventDefault();
  beforeNavigate?.();
  // vinext の SPA 履歴制御で一覧エントリが飛ばされる問題と referrer 欠落を防ぐため標準遷移を使う
  window.location.assign(path);
}

export const GALLERY_SEARCH_STORAGE_KEY = "logeek:gallery-search";
export const GALLERY_RESET_EVENT = "logeek:reset-gallery";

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

export function buildGalleryFilterSearch(filters: GalleryFilterState): string {
  const params = new URLSearchParams();
  if (filters.query.trim()) params.set("q", filters.query);
  if (filters.status !== "all") params.set("status", filters.status);
  if (filters.tag) params.set("tag", filters.tag);
  if (filters.gachaOnly) params.set("gacha", "1");
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

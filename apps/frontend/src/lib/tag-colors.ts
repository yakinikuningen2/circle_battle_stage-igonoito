const KNOWN_TAG_COLORS: Record<string, string> = {
  html: "#e77d57",
  javascript: "#c8a13b",
  python: "#5f8cb8",
  leaflet: "#6a9b65",
  typescript: "#467ec4",
  react: "#59a4b9",
  "next.js": "#646e7b",
  nextjs: "#646e7b",
  css: "#5b7ec4",
  "node.js": "#57925b",
  nodejs: "#57925b",
  "p5.js": "#c45b7d",
  processing: "#4d74b5",
  rust: "#b56947",
  go: "#4f98a8",
};

const FALLBACK_PALETTE = [
  "#5f8cb8",
  "#6a9b65",
  "#c8a13b",
  "#e77d57",
  "#59a4b9",
  "#8b6bb1",
  "#646e7b",
];

export function getTagColor(tag: string): string {
  const normalized = tag.trim().toLocaleLowerCase();
  const known = KNOWN_TAG_COLORS[normalized];
  if (known) return known;
  let hash = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = (hash * 31 + normalized.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length] ?? "#a4acb7";
}

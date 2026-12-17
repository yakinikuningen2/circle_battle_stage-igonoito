import type { GraphPost } from "@logeek/shared";

export const TECH_GROUPS = {
  language: "言語",
  framework: "フレームワーク",
  tool: "ツール・基盤",
  other: "その他",
} as const;
export type TechKind = keyof typeof TECH_GROUPS;
export type NodeKind = TechKind | "work";

type Work = {
  id: string;
  kind: "work";
  label: string;
  url: string;
  status: string;
  related: string[];
};
type Technology = {
  id: string;
  kind: TechKind;
  label: string;
  related: string[];
  uniqueWorks: string[];
};
export type TechGraphNode = Work | Technology;
type Edge = { work: string; tag: string; kind: TechKind };
type Point = readonly [number, number];

export const normalizeTechGraphText = (text: string) =>
  text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

const known = new Map<string, TechKind>();
for (const [kind, names] of [
  [
    "language",
    "TypeScript|JavaScript|Python|Rust|Go|Swift|Kotlin|Dart|C|C++|C#|Java|HTML|CSS|SQL|PHP|Ruby|Shell|MDX|GDScript",
  ],
  [
    "framework",
    "Next.js|React|Vue|Vue.js|Svelte|SvelteKit|Astro|Nuxt|Angular|VitePress|FastAPI|Flask|Django|Hono|Express|Three.js|p5.js|Flutter|Unity|Godot|SwiftUI|React Native",
  ],
  [
    "tool",
    "GitHub|Cloudflare|Cloudflare Workers|Cloudflare Pages|Vercel|Node.js|discord.js|Discord|PostgreSQL|SQLite|Supabase|Firebase|Tailwind CSS|daisyUI|shadcn/ui|Vite|Vitest|Playwright|Docker|pnpm|Web Audio API|NFC|IndexedDB",
  ],
] as const) {
  for (const name of names.split("|")) known.set(normalizeTechGraphText(name), kind);
}

function safeWorkUrl(value: string) {
  try {
    const url = new URL(value);
    // Do not merge distinct query strings or #world payloads in shared project links.
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
      ? url.href
      : "";
  } catch {
    return "";
  }
}

export const compareTechnologies = (a: Technology, b: Technology) =>
  b.uniqueWorks.length - a.uniqueWorks.length || a.label.localeCompare(b.label, "ja");

export function buildTechGraph(posts: readonly GraphPost[]) {
  const byId = new Map<string, TechGraphNode>();
  const works: Work[] = [],
    tagMap = new Map<string, Technology>(),
    edges: Edge[] = [];
  for (const post of posts) {
    const id = "work:" + post.id;
    if (byId.has(id) || !post.title.trim()) continue;
    const work: Work = {
      id,
      kind: "work",
      label: post.title.trim(),
      url: safeWorkUrl(post.url),
      status: post.status === "published" ? "公開中" : "開発中",
      related: [],
    };
    works.push(work);
    byId.set(id, work);
    for (const name of post.tags) {
      const label = name.trim(),
        key = normalizeTechGraphText(label),
        tagId = "tag:" + key;
      if (!key || work.related.includes(tagId)) continue;
      let tag = tagMap.get(tagId);
      if (!tag) {
        tag = { id: tagId, kind: known.get(key) ?? "other", label, related: [], uniqueWorks: [] };
        tagMap.set(tagId, tag);
        byId.set(tagId, tag);
      }
      tag.related.push(id);
      work.related.push(tagId);
      edges.push({ work: id, tag: tagId, kind: tag.kind });
    }
  }
  const tags = [...tagMap.values()];
  for (const tag of tags) {
    const seen = new Set<string>();
    tag.uniqueWorks = tag.related.filter((id) => {
      const work = byId.get(id);
      const url = work?.kind === "work" && work.url ? work.url : id;
      if (seen.has(url)) return false;
      seen.add(url);
      return true;
    });
  }
  tags.sort(compareTechnologies);
  return { works, tags, edges, byId };
}
type Model = ReturnType<typeof buildTechGraph>;

export function atlasLayout({ works, tags }: Model) {
  const w = 1080,
    h = 550,
    coordinates = new Map<string, Point>();
  const crowded = works.length > 16 || tags.length > 12;
  const angles = [198, 336, 146, 34, 235, 288, 107, 59, 180, 300, 259, 14, 79, 160, 322, 126];
  const chart = [
    [0.51, 0.47],
    [0.68, 0.6],
    [0.33, 0.38],
    [0.41, 0.67],
    [0.58, 0.72],
    [0.62, 0.31],
    [0.75, 0.41],
    [0.38, 0.28],
    [0.42, 0.5],
    [0.51, 0.23],
    [0.55, 0.61],
    [0.72, 0.69],
  ];
  if (!crowded) {
    works.forEach((n, i) => {
      const angle = ((angles[i] ?? 0) * Math.PI) / 180,
        spread = 1 - (i % 3) * 0.09;
      coordinates.set(n.id, [
        w * 0.51 + Math.cos(angle) * 344 * spread,
        h * 0.49 + Math.sin(angle) * 222 * spread,
      ]);
    });
    tags.forEach((n, i) => {
      const [x = 0.51, y = 0.47] = chart[i] ?? [];
      coordinates.set(n.id, [w * x, h * y]);
    });
  } else {
    // Keep the atlas usable beyond the original orbit's capacity. Existing nodes still
    // retain one point each; dense labels appear on search, focus, hover, or selection.
    const wave = [0, 0.17, 0.03, 0.1, 0.07, 0.14];
    works.forEach((n, i) => {
      const lane = Math.floor(i / 2),
        side = i % 2,
        rows = Math.min(13, Math.ceil((works.length - side) / 2));
      const x =
        w / 2 +
        (side ? 1 : -1) *
          (374 + Math.floor(lane / rows) * 22 - (wave[lane % wave.length] ?? 0) * 80);
      const y = 78 + (rows < 2 ? 0.5 : (lane % rows) / (rows - 1)) * 378 + (side ? 15 : 0);
      coordinates.set(n.id, [x, y]);
    });
    const cols = Math.min(14, Math.max(2, Math.ceil(Math.sqrt(tags.length * 0.86)))),
      rows = Math.ceil(tags.length / cols);
    tags.forEach((n, i) => {
      const row = Math.floor(i / cols),
        col = i % cols;
      const x =
        w / 2 +
        (col - (Math.min(cols, tags.length - row * cols) - 1) / 2) *
          Math.min(160, 565 / Math.max(1, cols - 1)) +
        (row % 2 ? 8 : -8);
      const y = h / 2 + (row - (rows - 1) / 2) * Math.min(76, 386 / Math.max(1, rows - 1));
      coordinates.set(n.id, [x, y]);
    });
  }
  return { w, h, crowded, coordinates, primary: tags[0]?.id ?? "" };
}

export function atlasCaption(node: TechGraphNode, crowded: boolean, narrow: boolean) {
  const isWork = node.kind === "work";
  const badge =
    !isWork && !crowded && node.uniqueWorks.length > 1 ? String(node.uniqueWorks.length) : "";
  const max = narrow ? 145 : 172,
    padding = isWork ? 35 : badge ? 44 : 27;
  let label = "",
    measured = 0;
  for (const ch of node.label) {
    const width = ch.charCodeAt(0) > 255 ? 14 : 7.6;
    if (measured + width + padding + 13 > max) {
      label += "…";
      measured += 13;
      break;
    }
    label += ch;
    measured += width;
  }
  return { label, badge, width: Math.min(max, Math.max(isWork ? 86 : 48, measured + padding)) };
}

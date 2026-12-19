import type { GraphPost } from "@logeek/shared";
import { buildGalleryFilterSearch } from "./gallery-filters";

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

export function getTechKind(label: string): TechKind {
  return known.get(normalizeTechGraphText(label)) ?? "other";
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
        tag = { id: tagId, kind: getTechKind(label), label, related: [], uniqueWorks: [] };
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

export const ATLAS_VIEW = { w: 1080, h: 550 } as const;
export const ATLAS_PORTRAIT_VIEW = { w: 420, h: 650 } as const;
export const ATLAS_INITIAL_ZOOM = 0.7;

function distributeSlots(count: number) {
  // Add each occupied slot in the widest available gap, without moving existing stars.
  const result = [0];
  const gaps = Array.from({ length: count }, (_, i) => Math.min(i, count - i));
  while (result.length < count) {
    let slot = 0;
    for (let i = 1; i < count; i++) {
      if ((gaps[i] ?? 0) > (gaps[slot] ?? 0)) slot = i;
    }
    result.push(slot);
    for (let i = 0; i < count; i++) {
      const distance = Math.abs(i - slot);
      gaps[i] = Math.min(gaps[i] ?? 0, distance, count - distance);
    }
  }
  return result;
}

function starSeed(key: string) {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash >>> 0) / 4294967296;
}

type Band = { start: number; capacity: number; size: number };
type Orbit = { rx: number; ry: number; kind: "work" | "guide" };

export function atlasLayout({ works, tags, edges }: Model, portrait = false) {
  const { w, h } = portrait ? ATLAS_PORTRAIT_VIEW : ATLAS_VIEW;
  const x = w / 2;
  const y = portrait ? h / 2 : 270;
  const tilt = portrait ? -7 : -8;
  const outerX = portrait ? 178 : 437;
  const outerY = portrait ? 282 : 195;
  const tiltRad = (tilt * Math.PI) / 180;
  const cos = Math.cos(tiltRad);
  const sin = Math.sin(tiltRad);
  const coordinates = new Map<string, Point>();
  const workOrbits: Orbit[] = [];

  function scatter(
    items: readonly TechGraphNode[],
    band: Band,
    rx: number,
    ry: number,
    phase: number,
  ) {
    const slots = distributeSlots(band.capacity);
    const step = (2 * Math.PI) / band.capacity;
    for (let i = 0; i < band.size; i++) {
      const node = items[band.start + i];
      if (!node) continue;
      const angle = phase + step * ((slots[i] ?? 0) + (starSeed(node.id) - 0.5) * 0.32);
      const spread = 1 + (starSeed(node.id + "radius") - 0.5) * 0.046;
      const px = Math.cos(angle) * rx * spread;
      const py = Math.sin(angle) * ry * spread;
      coordinates.set(node.id, [x + px * cos - py * sin, y + px * sin + py * cos]);
    }
  }

  const workBands: Band[] = [];
  for (let used = 0; used < works.length;) {
    const capacity = 18 + Math.max(0, workBands.length - 1) * 4;
    const size = Math.min(works.length - used, capacity);
    workBands.push({ start: used, capacity, size });
    used += size;
  }
  const gaps = Math.max(1, workBands.length - 1);
  const spacingX = Math.min(portrait ? 31 : 92, (portrait ? 69 : 196) / gaps);
  const spacingY = Math.min(portrait ? 56 : 44, (portrait ? 125 : 88) / gaps);
  workBands.forEach((band, i) => {
    const rx = outerX - i * spacingX;
    const ry = outerY - i * spacingY;
    scatter(works, band, rx, ry, -0.59 + (i % 2) * 0.52 + (i % 3) * 0.09);
    workOrbits.push({ rx, ry, kind: "work" });
  });

  const primary = tags[0]?.id ?? "";
  if (primary)
    coordinates.set(primary, [
      x + (starSeed(primary) - 0.5) * (portrait ? 26 : 56),
      y + (starSeed(primary + "center") - 0.5) * (portrait ? 48 : 24),
    ]);
  const otherTags = tags.slice(1);
  const tagBands: Band[] = [];
  for (let used = 0; used < otherTags.length;) {
    const capacity = tagBands.length === 0 ? 8 : 18 + (tagBands.length - 1) * 5;
    const size = Math.min(otherTags.length - used, capacity);
    tagBands.push({ start: used, capacity, size });
    used += size;
  }
  const innermost = workOrbits.at(-1);
  const tagMaxX = Math.min(portrait ? 95 : 229, (innermost?.rx ?? outerX) - (portrait ? 19 : 31));
  const tagMaxY = Math.min(portrait ? 164 : 111, (innermost?.ry ?? outerY) - 25);
  tagBands.forEach((band, i) => {
    const fraction = (i + 1) / Math.max(2, tagBands.length);
    scatter(otherTags, band, tagMaxX * fraction, tagMaxY * fraction, 0.96 + (i % 2) * 0.42);
  });

  const orbits: Orbit[] = [
    { rx: portrait ? 195 : 482, ry: portrait ? 310 : 226, kind: "guide" },
    ...workOrbits,
  ];
  const idleEdge = Math.max(0.09, 0.29 * Math.pow(24 / Math.max(24, edges.length), 0.76));
  return {
    w,
    h,
    x,
    y,
    tilt,
    crowded: works.length + tags.length > 30,
    coordinates,
    primary,
    idleEdge,
    orbits,
  };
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

export function atlasGalleryHref(label: string) {
  return (
    "/" +
    buildGalleryFilterSearch({
      query: label,
      status: "all",
      tags: [],
      match: "all",
      gachaOnly: false,
    })
  );
}

import { describe, expect, it } from "vitest";
import type { GraphPost } from "@logeek/shared";
import { atlasGalleryHref, atlasLayout, buildTechGraph } from "./tech-graph-model";

function post(i: number, url: string, tags = ["Vercel"]): GraphPost {
  return {
    id: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    title: `作品 ${i}`,
    status: "published",
    url,
    tags,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("technology atlas", () => {
  it("deduplicates exact project URLs but preserves different query strings and fragments", () => {
    const posts = [
      post(1, "https://example.com/?x=1#a", ["Vercel", " Ｖｅｒｃｅｌ "]),
      post(2, "https://example.com/?x=1#a"),
      post(3, "https://example.com/?x=1#b"),
      post(4, "https://example.com/?x=2#a"),
    ];
    const model = buildTechGraph(posts);
    expect(model.tags).toHaveLength(1);
    expect(model.edges).toHaveLength(4);
    expect(model.tags[0]?.uniqueWorks).toHaveLength(3);
    expect(model.works.map((p) => p.url)).toEqual(posts.map((p) => p.url));
  });

  it("does not expose credential-bearing or non-HTTP work links", () => {
    const model = buildTechGraph([
      post(1, "javascript:alert(1)"),
      post(2, "https://user:pass@example.com/"),
    ]);
    expect(model.works.map((p) => p.url)).toEqual(["", ""]);
  });

  it("uses stable orbits and provides coordinates for dense data", () => {
    const small = atlasLayout(buildTechGraph([post(1, "https://example.com/")]));
    expect(small.primary).toBe("tag:vercel");
    expect(small.orbits.filter((ring) => ring.kind === "work")).toHaveLength(1);
    expect(small.coordinates.get(small.primary)).toEqual(
      atlasLayout(buildTechGraph([post(1, "https://example.com/")])).coordinates.get(small.primary),
    );
    const model = buildTechGraph(
      Array.from({ length: 100 }, (_, i) =>
        post(i + 1, `https://example.com/${i}`, [`technology ${i}`]),
      ),
    );
    const dense = atlasLayout(model);
    expect(dense.crowded).toBe(true);
    expect(dense.coordinates.size).toBe(200);
    expect(
      [...dense.coordinates.values()].every(
        ([x, y]) => x >= 0 && x <= dense.w && y >= 0 && y <= dense.h,
      ),
    ).toBe(true);
  });

  it("keeps earlier stars in place when another work orbit is added", () => {
    const sample = Array.from({ length: 35 }, (_, i) =>
      post(i + 1, "https://example.com/" + i, ["Vercel", "技術" + (i % 26)]),
    );
    const first = atlasLayout(buildTechGraph(sample.slice(0, 18)));
    const dense = atlasLayout(buildTechGraph(sample));
    expect(dense.orbits.filter((ring) => ring.kind === "work")).toHaveLength(2);
    for (let i = 0; i < 18; i++) {
      const entry = sample[i];
      if (!entry) throw new Error("Missing sample");
      expect(dense.coordinates.get("work:" + entry.id)).toEqual(
        first.coordinates.get("work:" + entry.id),
      );
    }
    expect(
      new Set([...dense.coordinates.values()].map(([x, y]) => JSON.stringify([x, y]))).size,
    ).toBe(62);
  });

  it.each([1, 35, 100])(
    "builds a deterministic portrait atlas for %i works without cropping nodes",
    (count) => {
      const sample = Array.from({ length: count }, (_, i) =>
        post(i + 1, "https://example.com/" + i, ["Vercel", "技術" + (i % 26)]),
      );
      const model = buildTechGraph(sample);
      const wide = atlasLayout(model);
      const tall = atlasLayout(model, true);
      expect(wide).toMatchObject({ w: 1080, h: 550 });
      expect(tall).toMatchObject({ w: 420, h: 650 });
      expect(tall.coordinates.size).toBe(wide.coordinates.size);
      expect(tall.coordinates).toEqual(atlasLayout(model, true).coordinates);
      expect(tall.orbits.every(({ rx, ry }) => ry > rx)).toBe(true);
      expect(
        [...tall.coordinates.values()].every(
          ([x, y]) => x > 0 && x < tall.w && y > 0 && y < tall.h,
        ),
      ).toBe(true);
      if (count > 1) {
        const positions = model.works.map(({ id }) => tall.coordinates.get(id)!);
        const xs = positions.map(([x]) => x);
        const ys = positions.map(([, y]) => y);
        const spreadX = Math.max(...xs) - Math.min(...xs);
        const spreadY = Math.max(...ys) - Math.min(...ys);
        expect(spreadX).toBeGreaterThan(300);
        expect(spreadY).toBeGreaterThan(spreadX * 1.4);
      }
    },
  );

  it("opens a clean gallery search for a selected technology or work title", () => {
    expect(atlasGalleryHref("Tailwind CSS")).toBe("/?q=Tailwind+CSS");
    const search = new URL(atlasGalleryHref("語彙召喚 & #LOG"), "https://example.com").searchParams;
    expect([...search.entries()]).toEqual([["q", "語彙召喚 & #LOG"]]);
  });
});

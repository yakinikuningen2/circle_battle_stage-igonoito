import { describe, expect, it } from "vitest";
import type { GraphPost } from "@logeek/shared";
import { atlasLayout, buildTechGraph } from "./tech-graph-model";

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

  it("keeps the approved primary placement and provides coordinates for dense data", () => {
    const small = atlasLayout(buildTechGraph([post(1, "https://example.com/")]));
    expect(small.primary).toBe("tag:vercel");
    expect(small.coordinates.get(small.primary)).toEqual([1080 * 0.51, 550 * 0.47]);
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
});

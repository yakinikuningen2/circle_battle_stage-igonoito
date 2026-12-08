import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import { PostGrid } from "./post-list";

function makePosts(count: number): PostResponse[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `post-${index}`,
    title: `作品番号 ${index}`,
    comment: "作品の説明",
    url: "https://example.com",
    status: index % 2 === 0 ? "wip" : "published",
    tags: ["TypeScript"],
    ogpImageUrl: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
}

describe("PostGrid", () => {
  it.each([1, 60])("renders all %i posts once in the received order", (count) => {
    const posts = makePosts(count);
    const html = renderToStaticMarkup(<PostGrid posts={posts} />);
    const titles = Array.from(html.matchAll(/作品番号 \d+/g), (match) => match[0]);
    expect(titles).toEqual(posts.map((post) => post.title));
    expect(html).toContain("開発中");
    if (count > 1) expect(html).toContain("公開中");
  });
});

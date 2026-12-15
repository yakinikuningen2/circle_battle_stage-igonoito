import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import {
  detectLiveChanges,
  filterPosts,
  getPostTags,
  getTagCounts,
  PostGrid,
  sortPosts,
} from "./post-list";
import { TagFilter } from "./tag-filter";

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

describe("filterPosts", () => {
  it("filters by title or tag and status without changing the input order", () => {
    const posts = makePosts(3);
    expect(filterPosts(posts, "typescript", "all")).toEqual(posts);
    expect(filterPosts(posts, "作品番号 1", "published")).toEqual([posts[1]]);
    expect(filterPosts(posts, "typescript", "wip")).toEqual([posts[0], posts[2]]);
    expect(filterPosts(posts, "unknown", "all")).toEqual([]);
  });

  it("combines exact tag selection with the query and status", () => {
    const posts = makePosts(3);
    posts[1]!.tags = ["React", "typescript"];
    posts[2]!.tags = ["React Native"];
    expect(filterPosts(posts, "", "all", "React")).toEqual([posts[1]]);
    expect(filterPosts(posts, "", "wip", "React")).toEqual([]);
    expect(filterPosts(posts, "番号 1", "published", "TYPESCRIPT")).toEqual([posts[1]]);
    expect(filterPosts(posts, "", "all", "")).toEqual(posts);
  });
});

describe("tag selection", () => {
  it("derives unique options from all posts without losing case-insensitive matches", () => {
    const posts = makePosts(2);
    posts[0]!.tags = ["React", "TypeScript"];
    posts[1]!.tags = ["react", "Python"];
    expect(getPostTags(posts)).toEqual(["Python", "React", "TypeScript"]);
    const html = renderToStaticMarkup(
      <TagFilter tags={getPostTags(posts)} selectedTag="React" onChange={() => {}} />,
    );
    expect(html).toContain('for="gallery-tag"');
    expect(html).toContain('<option value="React" selected="">React</option>');
  });
});

describe("detectLiveChanges", () => {
  it("does not highlight existing posts on initial load", () => {
    const initialPosts = makePosts(2);
    const result = detectLiveChanges(null, initialPosts);
    expect(result.created).toEqual([]);
    expect(result.updated).toEqual([]);
    expect(result.nextSnapshot.size).toBe(2);
  });

  it("distinguishes newly created and updated posts after initial load", () => {
    const initialPosts = makePosts(2);
    const first = detectLiveChanges(null, initialPosts);
    const nextPosts: PostResponse[] = [
      { ...initialPosts[0]! },
      { ...initialPosts[1]!, title: "更新後の作品", updatedAt: "2026-01-02T00:00:00Z" },
      { ...makePosts(1)[0]!, id: "post-new", title: "新着作品" },
    ];
    const second = detectLiveChanges(first.nextSnapshot, nextPosts);
    expect(second.created).toEqual(["post-new"]);
    expect(second.updated).toEqual(["post-1"]);
  });
});

describe("sortPosts and getTagCounts", () => {
  it("sorts posts by newest, oldest, and title", () => {
    const posts = makePosts(3);
    posts[0]!.title = "B作品";
    posts[0]!.createdAt = "2026-01-02T00:00:00Z";
    posts[1]!.title = "A作品";
    posts[1]!.createdAt = "2026-01-03T00:00:00Z";
    posts[2]!.title = "C作品";
    posts[2]!.createdAt = "2026-01-01T00:00:00Z";

    expect(sortPosts(posts, "new").map((p) => p.id)).toEqual(["post-1", "post-0", "post-2"]);
    expect(sortPosts(posts, "old").map((p) => p.id)).toEqual(["post-2", "post-0", "post-1"]);
    expect(sortPosts(posts, "name").map((p) => p.id)).toEqual(["post-1", "post-0", "post-2"]);
  });

  it("counts tags across posts sorted by frequency then name", () => {
    const posts = makePosts(2);
    posts[0]!.tags = ["React", "TypeScript", "React"];
    posts[1]!.tags = ["Python", "TypeScript"];
    expect(getTagCounts(posts)).toEqual([
      { tag: "TypeScript", count: 2 },
      { tag: "Python", count: 1 },
      { tag: "React", count: 1 },
    ]);
  });
});

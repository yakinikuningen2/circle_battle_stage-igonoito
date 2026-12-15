import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import { filterPosts, getPostTags, PostGrid } from "./post-list";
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

  it("matches author displayName in search query and renders Orbital Spine without register/edit dialogs", () => {
    const posts = makePosts(2);
    posts[0]!.author = { displayName: "Sora", githubUrl: null, xUrl: null };
    posts[1]!.author = { displayName: "Yui", githubUrl: "https://github.com/yui", xUrl: null };
    expect(filterPosts(posts, "yui", "all")).toEqual([posts[1]]);

    const html = renderToStaticMarkup(<PostGrid posts={posts} />);
    expect(html).toContain("NODE 01");
    expect(html).toContain("NODE 02");
    expect(html).toContain("from-left");
    expect(html).toContain("from-right");
    expect(html).not.toContain("作品を登録");
    expect(html).not.toContain("掲載内容を編集");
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

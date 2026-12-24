import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import {
  buildGalleryFilterSearch,
  filterPosts,
  getPostTags,
  isSameNormalizedTag,
  parseGalleryFilterSearch,
  PostGrid,
} from "./post-list";
import { resolveBackToGalleryHref } from "@/lib/gallery-filters";
import { PostCard } from "./post-card";
import { PostDetail } from "./post-detail";
import { PostDetailModal } from "./post-detail-modal";
import { ChallengeRail, elapsed } from "./challenge-rail";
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
  it("お題付きの作品を絞り込み、カード・モーダル・詳細に反映する", () => {
    const posts = makePosts(2);
    const post = posts[0]!;
    post.prompt = { theme: "猫", format: "日記", rule: "音が鳴る", level: "easy" };
    expect(filterPosts(posts, "type", "wip", [], true)).toEqual([post]);
    expect(filterPosts(posts, "", "published", [], true)).toEqual([]);
    const cardHtml = renderToStaticMarkup(<PostCard post={post} />);
    expect(cardHtml).toContain("お題ガシャ作品");
    const modalHtml = renderToStaticMarkup(<PostDetailModal post={post} onClose={() => {}} />);
    const detailHtml = renderToStaticMarkup(<PostDetail post={post} />);
    for (const part of ["猫", "日記", "音が鳴る", "ゆるめ"]) {
      expect(modalHtml).toContain(part);
      expect(detailHtml).toContain(part);
    }
  });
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
    expect(filterPosts(posts, "", "all", ["React"])).toEqual([posts[1]]);
    expect(filterPosts(posts, "", "wip", ["React"])).toEqual([]);
    expect(filterPosts(posts, "番号 1", "published", ["TYPESCRIPT"])).toEqual([posts[1]]);
    expect(filterPosts(posts, "", "all", [])).toEqual(posts);
  });

  it("combines multiple exact tag filters with AND or OR while still applying search and status", () => {
    const posts = makePosts(4);
    posts[0]!.tags = ["React", "p5.js"];
    posts[1]!.tags = ["React", "p5.js-extra"];
    posts[2]!.tags = ["Ｐ５．ＪＳ"];
    posts[3]!.tags = ["Vue"];
    expect(filterPosts(posts, "", "all", ["React", "p5.js"])).toEqual([posts[0]]);
    expect(filterPosts(posts, "", "all", ["React", "p5.js"], false, "any")).toEqual(
      posts.slice(0, 3),
    );
    expect(filterPosts(posts, "番号", "published", ["React", "p5.js"], false, "any")).toEqual([
      posts[1],
    ]);
  });

  it("matches the author name and renders a compact gallery without register/edit dialogs", () => {
    const posts = makePosts(2);
    posts[0]!.author = { displayName: "Sora", githubUrl: null, xUrl: null };
    posts[1]!.author = { displayName: "Yui", githubUrl: "https://github.com/yui", xUrl: null };
    expect(filterPosts(posts, "yui", "all")).toEqual([posts[1]]);

    const html = renderToStaticMarkup(<PostGrid posts={posts} />);
    expect(html).not.toContain("NODE ");
    expect(html).toContain("works-grid");
    expect(html).toContain("from-left");
    expect(html).toContain("from-right");
    expect(html).not.toContain("作品を登録");
    expect(html).not.toContain("掲載内容を編集");
  });

  it("handles full-width characters, leading # tags, multi-term queries, and author GitHub handles", () => {
    const posts = makePosts(3);
    posts[0] = {
      ...posts[0]!,
      title: "Overlay",
      tags: ["Next.js", "TypeScript"],
      author: {
        displayName: "もみじまんじゅ",
        githubUrl: "https://github.com/momijyu",
        xUrl: null,
      },
    };
    posts[1] = {
      ...posts[1]!,
      title: "hibana",
      tags: ["Python", "Vercel"],
      author: {
        displayName: "もみじまんじゅ",
        githubUrl: "https://github.com/momijyu",
        xUrl: null,
      },
    };
    posts[2] = {
      ...posts[2]!,
      title: "第1回 #Google",
      tags: ["Django", "Tailwind CSS", "Cloudflare Workers", "React Native"],
      author: { displayName: "別作者", githubUrl: null, xUrl: null },
    };

    expect(filterPosts(posts, "Ｏｖｅｒｌａｙ", "all")).toEqual([posts[0]]);
    expect(filterPosts(posts, "#Python", "all")).toEqual([posts[1]]);
    expect(filterPosts(posts, "#Go", "all")).toEqual([]);
    expect(filterPosts(posts, "#Google", "all")).toEqual([]);
    expect(filterPosts(posts, "#Tailwind CSS", "all")).toEqual([posts[2]]);
    expect(filterPosts(posts, "#Tailwind  CSS", "all")).toEqual([posts[2]]);
    expect(filterPosts(posts, "#Cloudflare   Workers", "all")).toEqual([posts[2]]);
    expect(filterPosts(posts, "#React\u3000Native", "all")).toEqual([posts[2]]);
    expect(filterPosts(posts, "第1回  #Tailwind  CSS", "all")).toEqual([posts[2]]);
    expect(filterPosts(posts, "hibana Python", "all")).toEqual([posts[1]]);
    expect(filterPosts(posts, "momijyu", "all")).toEqual([posts[0], posts[1]]);
    expect(filterPosts(posts, "github", "all")).toEqual([]);
  });

  it("serializes and parses gallery filter search params while preserving unrelated query params", () => {
    const encoded = buildGalleryFilterSearch(
      {
        query: "hibana Python",
        status: "published",
        tags: ["Python", "p5.js"],
        match: "any",
        gachaOnly: true,
      },
      "?utm_source=discord&q=old",
    );
    expect(encoded).toContain("utm_source=discord");
    expect(parseGalleryFilterSearch(encoded)).toEqual({
      query: "hibana Python",
      status: "published",
      tags: ["Python", "p5.js"],
      match: "any",
      gachaOnly: true,
    });
    expect(
      buildGalleryFilterSearch(
        { query: "", status: "all", tags: [], match: "all", gachaOnly: false },
        encoded,
      ),
    ).toBe("?utm_source=discord");
    expect(parseGalleryFilterSearch("?status=invalid")).toEqual({
      query: "",
      status: "all",
      tags: [],
      match: "all",
      gachaOnly: false,
    });
    expect(
      buildGalleryFilterSearch({
        query: "",
        status: "all",
        tags: [],
        match: "all",
        gachaOnly: false,
      }),
    ).toBe("");
    expect(parseGalleryFilterSearch("?tag=React&tag=%20react%20&tag=&match=invalid").tags).toEqual([
      "React",
    ]);
  });

  it("restores gallery search only when coming directly from the gallery page", () => {
    expect(
      resolveBackToGalleryHref(
        "https://logeek.example/?q=hibana&utm_source=discord",
        "https://logeek.example",
      ),
    ).toBe("/?q=hibana&utm_source=discord");
    expect(resolveBackToGalleryHref("", "https://logeek.example")).toBe("/");
    expect(
      resolveBackToGalleryHref("https://discord.com/channels/1/2", "https://logeek.example"),
    ).toBe("/");
    expect(
      resolveBackToGalleryHref(
        "https://logeek.example/posts/abc?q=hibana",
        "https://logeek.example",
      ),
    ).toBe("/");
  });
});

describe("tag selection", () => {
  it("derives unique options from all posts without losing case-insensitive or full-width matches", () => {
    const posts = makePosts(3);
    posts[0]!.tags = ["React", "TypeScript"];
    posts[1]!.tags = ["react", "Python"];
    posts[2]!.tags = ["Ｐｙｔｈｏｎ"];
    expect(getPostTags(posts)).toEqual(["Python", "React", "TypeScript"]);
    expect(isSameNormalizedTag("Ｐｙｔｈｏｎ", "Python")).toBe(true);
    expect(isSameNormalizedTag("", "Python")).toBe(false);
    const html = renderToStaticMarkup(
      <TagFilter
        tags={[...getPostTags(posts), "p5.js"]}
        selectedTags={["React", "Python"]}
        match="any"
        onChange={() => {}}
        onMatchChange={() => {}}
      />,
    );
    expect(html).toContain("タグで絞る");
    expect(html).toContain("p5.js");
    expect(html).toContain("Reactの絞り込みを解除");
    expect(html).toContain('aria-pressed="true">いずれかを含む');
    expect(html).not.toContain("すべてのタグ");
  });
});
describe("開発中の挑戦", () => {
  it("0件なら場所を取らず、挑戦を作品件数と分けて表示する", () => {
    expect(renderToStaticMarkup(<ChallengeRail items={[]} finished={null} />)).toBe("");
    const item = {
      id: crypto.randomUUID(),
      displayName: "りん",
      theme: "宇宙",
      format: "ゲーム",
      rule: "音が鳴る",
      startedAt: "2026-12-14T15:25:00.000Z",
      level: "easy" as const,
    };
    const html = renderToStaticMarkup(<ChallengeRail items={[item]} finished={null} />);
    for (const value of ["開発中の挑戦", "りん", "宇宙", "ゲーム", "音が鳴る", "2026/12/15 00:25"])
      expect(html).toContain(value);
    expect(elapsed(item.startedAt, Date.parse(item.startedAt) + 3660000)).toBe("1時間1分経過");
  });
  it("完了した作品だけを強調し、詳細にリンクする", () => {
    const posts = makePosts(2);
    const post = posts[0]!;
    const html = renderToStaticMarkup(<ChallengeRail items={[]} finished={{ id: "test", post }} />);
    expect(html).toContain("/posts/" + post.id);
    expect(html).not.toContain("開発中の挑戦");
    expect(
      renderToStaticMarkup(<PostGrid posts={posts} finishedId={post.id} />).match(
        /challenge-result/g,
      ),
    ).toHaveLength(1);
  });
});

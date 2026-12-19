import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import { FallbackArtwork } from "./fallback-art";
import { PostCard } from "./post-card";

const post: PostResponse = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "試作アプリ",
  comment: "少しずつ制作中です。",
  url: "https://example.com/project",
  status: "wip",
  tags: ["React", "TypeScript"],
  ogpImageUrl: null,
  createdAt: "2026-12-07T18:00:00Z",
  updatedAt: "2026-12-07T18:00:00Z",
};

describe("PostCard", () => {
  it("renders an OGP image when available without an empty image placeholder", () => {
    const withImage = renderToStaticMarkup(
      <PostCard post={{ ...post, ogpImageUrl: "https://example.com/preview.png" }} />,
    );
    const withoutImage = renderToStaticMarkup(<PostCard post={post} />);
    expect(withImage).toContain('src="https://example.com/preview.png"');
    expect(withoutImage).not.toContain("<img");
    expect(withoutImage).not.toContain("media-placeholder");
  });

  it.each(["https://example.com/project", "http://example.com/project"])(
    "opens an allowed URL safely: %s",
    (url) => {
      const html = renderToStaticMarkup(<PostCard post={{ ...post, url }} />);
      expect(html).toContain(`href="${url}"`);
      expect(html).toContain('target="_blank"');
      expect(html).toContain('rel="noopener noreferrer"');
      expect(html).toContain("新しいタブで開く");
    },
  );

  it.each([
    "javascript:alert(1)",
    "data:text/html,hello",
    "file:///etc/passwd",
    "//example.com/project",
    "not a URL",
    "",
  ])("keeps the title but does not link an invalid URL: %s", (url) => {
    const html = renderToStaticMarkup(<PostCard post={{ ...post, url }} />);
    expect(html).toContain(post.title);
    expect(html).not.toContain(`href="${url}"`);
    expect(html).not.toContain("target=");
  });

  it("renders content, tags, development status and a deterministic Japan date", () => {
    const html = renderToStaticMarkup(<PostCard post={post} />);
    for (const text of [post.title, post.comment, "React", "TypeScript", "開発中", "2026/12/08"]) {
      expect(html).toContain(text);
    }
    expect(html).toMatch(new RegExp(`datetime="${post.createdAt}"`, "i"));
  });

  it("renders the published status and empty-comment fallback", () => {
    const html = renderToStaticMarkup(
      <PostCard post={{ ...post, status: "published", comment: "" }} />,
    );
    expect(html).toContain("公開中");
    expect(html).toContain("この作品の紹介文はまだありません。");
  });

  it("does not link API posts to mock detail pages", () => {
    const html = renderToStaticMarkup(
      <PostCard
        post={{ ...post, tags: ["React", "TypeScript", "Node.js", "PostgreSQL"] }}
        showDetail={false}
      />,
    );
    expect(html).not.toContain(`/posts/${post.id}`);
    expect(html).toContain(`href="${post.url}"`);
    expect(html).toContain("#PostgreSQL");
    expect(html).not.toContain("+1");
  });

  it("shows sample tags as labels and keeps the detail link", () => {
    const html = renderToStaticMarkup(<PostCard post={post} />);
    expect(html).toContain(">#React</span>");
    expect(html).not.toContain("/?tag=");
    expect(html).toContain(`href="/posts/${post.id}"`);
    expect(html).not.toContain("詳細を見る");
    expect(html).not.toContain("NODE ");
  });

  it("makes the cover and secondary action open the same in-page detail, not the title", () => {
    const html = renderToStaticMarkup(<PostCard post={post} onOpen={() => {}} />);
    expect(html).toContain(`aria-label="${post.title}の詳細を開く"`);
    expect(html).toContain('aria-haspopup="dialog">詳細を見る</button>');
    expect(html).not.toContain(`href="/posts/${post.id}"`);
    expect(html.indexOf("作品を見る")).toBeLessThan(html.indexOf("詳細を見る"));
    expect(html).not.toContain("group-hover:text-cyan");
  });

  it("renders author displayName and safe GitHub / X links when registered", () => {
    const html = renderToStaticMarkup(
      <PostCard
        post={{
          ...post,
          author: {
            displayName: "Kento",
            githubUrl: "https://github.com/kento-dev",
            xUrl: "https://x.com/kento_x",
          },
        }}
      />,
    );
    expect(html).toContain("Kento");
    expect(html).not.toContain('class="avatar"');
    expect(html).toContain('href="https://github.com/kento-dev"');
    expect(html).toContain('href="https://x.com/kento_x"');
  });

  it("escapes user content instead of interpreting HTML", () => {
    const html = renderToStaticMarkup(
      <PostCard
        post={{ ...post, title: '<script>alert("title")</script>', comment: "<img src=x>" }}
      />,
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("work-excerpt");
  });

  it("renders non-negative SVG dimensions across diverse FallbackArtwork seeds", () => {
    for (let i = 0; i < 32; i++) {
      const svg = renderToStaticMarkup(
        <FallbackArtwork seed={`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`} />,
      );
      expect(svg).not.toMatch(/\b(?:height|width)="-/);
    }
  });

  it("renders alternate card positions without node dots or slide-in state", () => {
    const leftHtml = renderToStaticMarkup(<PostCard post={post} index={0} />);
    const rightHtml = renderToStaticMarkup(<PostCard post={post} index={1} />);
    expect(leftHtml).toContain("from-left");
    expect(leftHtml).not.toContain("orb-node-dot");
    expect(leftHtml).not.toContain("waiting");
    expect(rightHtml).toContain("from-right");
    expect(rightHtml).not.toContain("orb-node-dot");
    expect(rightHtml).not.toContain("waiting");
  });
});

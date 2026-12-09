import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import { HomeIntro } from "./home-intro";

const post: PostResponse = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "作品",
  url: "https://example.com",
  comment: "",
  status: "wip",
  tags: ["React", "TypeScript"],
  ogpImageUrl: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("HomeIntro", () => {
  it("counts the fetched posts and distinct tags", () => {
    const html = renderToStaticMarkup(
      <HomeIntro posts={[post, { ...post, id: "another", tags: ["React", "Next.js"] }]} />,
    );
    expect(html).toContain("2件");
    expect(html).toContain("3種類");
    expect(html).toContain('href="#works"');
    expect(html).toContain('href="#register-guide"');
    expect(html).toContain("/register");
  });

  it("shows zero counts for a successful empty response", () => {
    const html = renderToStaticMarkup(<HomeIntro posts={[]} />);
    expect(html).toContain("0件");
    expect(html).toContain("0種類");
  });

  it("hides counts while data is unavailable", () => {
    const html = renderToStaticMarkup(<HomeIntro />);
    expect(html).not.toContain("home-stats");
    expect(html).toContain("作品の登録方法");
  });
});

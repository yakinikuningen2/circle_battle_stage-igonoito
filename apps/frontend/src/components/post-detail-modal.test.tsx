import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PostResponse } from "@logeek/shared";
import { PostDetailModal, resolveModalFocusWrapTarget } from "./post-detail-modal";

const post: PostResponse = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "<作品>",
  comment: "作品の説明\n全文",
  url: "https://example.com/project",
  status: "wip",
  tags: ["React", "TypeScript", "Node", "CSS"],
  ogpImageUrl: "https://example.com/image.png",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

describe("PostDetailModal", () => {
  it("shows the full description, all tags, status, image and safe external link", () => {
    const html = renderToStaticMarkup(<PostDetailModal post={post} onClose={() => {}} />);
    expect(html).toContain("&lt;作品&gt;");
    expect(html).toContain("作品の説明\n全文");
    expect(html).toContain("#CSS");
    expect(html).toContain("開発中");
    expect(html).toContain('src="https://example.com/image.png"');
    expect(html).not.toContain("画像なし");
    expect(html).toContain('href="https://example.com/project"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('aria-label="閉じる"');
    expect(html).not.toContain("詳細ページを見る");
    expect(html).not.toContain("作品を編集");
  });

  it("does not create image or external link elements for unsafe or missing URLs", () => {
    const html = renderToStaticMarkup(
      <PostDetailModal
        post={{
          ...post,
          url: "javascript:alert(1)",
          ogpImageUrl: null,
          author: {
            displayName: "Kento",
            githubUrl: "https://github.com/kento-dev",
            xUrl: null,
          },
        }}
        onClose={() => {}}
      />,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("<svg");
    expect(html).not.toContain("画像なし");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("作品を開く");
    expect(html).not.toContain(`href="/posts/${post.id}"`);
    expect(html).toContain("Kento");
    expect(html).toContain('href="https://github.com/kento-dev"');
  });

  it("wraps Tab focus from the last element to the first and Shift+Tab from the first to the last", () => {
    const items = ["close", "link", "detail"] as const;
    expect(resolveModalFocusWrapTarget(items, "detail", false)).toBe("close");
    expect(resolveModalFocusWrapTarget(items, "link", false)).toBeNull();
    expect(resolveModalFocusWrapTarget(items, "close", true)).toBe("detail");
    expect(resolveModalFocusWrapTarget(items, "link", true)).toBeNull();
    expect(resolveModalFocusWrapTarget([], null, false)).toBeNull();
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SiteHeader } from "./site-header";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

describe("SiteHeader", () => {
  it("renders the LOG brand and both gallery and graph links", () => {
    const html = renderToStaticMarkup(<SiteHeader />);
    expect(html).toContain(">LOG<");
    expect(html).toContain('class="brand-mark" aria-hidden="true"');
    expect(html).toContain("作品一覧");
    expect(html).toContain('href="/graph"');
    expect(html).toContain("技術マップ");
  });
});

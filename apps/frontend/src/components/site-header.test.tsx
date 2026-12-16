import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SiteHeader } from "./site-header";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

describe("SiteHeader", () => {
  it("renders LOG brand and gallery link without the unfinished graph link", () => {
    const html = renderToStaticMarkup(<SiteHeader />);
    expect(html).toContain(">LOG<");
    expect(html).toContain('class="brand-mark" aria-hidden="true"');
    expect(html).toContain("作品一覧");
    expect(html).not.toContain("/graph");
    expect(html).not.toContain("技術マップ");
  });
});

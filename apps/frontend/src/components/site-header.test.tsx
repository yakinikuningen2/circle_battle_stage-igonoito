import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { shouldResetGalleryOnHeaderClick, SiteHeader } from "./site-header";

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

  it("resets gallery filters only on unmodified primary clicks on the gallery route", () => {
    const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    expect(shouldResetGalleryOnHeaderClick("/", plain)).toBe(true);
    expect(shouldResetGalleryOnHeaderClick("/graph", plain)).toBe(false);
    expect(shouldResetGalleryOnHeaderClick("/", { ...plain, metaKey: true })).toBe(false);
    expect(shouldResetGalleryOnHeaderClick("/", { ...plain, ctrlKey: true })).toBe(false);
    expect(shouldResetGalleryOnHeaderClick("/", { ...plain, shiftKey: true })).toBe(false);
    expect(shouldResetGalleryOnHeaderClick("/", { ...plain, altKey: true })).toBe(false);
    expect(shouldResetGalleryOnHeaderClick("/", { ...plain, button: 1 })).toBe(false);
  });
});

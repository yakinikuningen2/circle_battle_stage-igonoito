import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSiteOgpMetadata, resolveSiteOrigin } from "./site-metadata";

const mockHeaders = new Headers({
  host: "logeek.example",
  "x-forwarded-proto": "https",
});

vi.mock("next/headers", () => ({
  headers: async () => mockHeaders,
}));

describe("site-metadata", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    mockHeaders.set("host", "logeek.example");
    mockHeaders.delete("x-forwarded-host");
    mockHeaders.set("x-forwarded-proto", "https");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("prefers NEXT_PUBLIC_SITE_URL when configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://gallery.logeek.dev/works");
    expect(await resolveSiteOrigin()).toBe("https://gallery.logeek.dev");
  });

  it("falls back to forwarded request headers when NEXT_PUBLIC_SITE_URL is unset", async () => {
    mockHeaders.set("x-forwarded-host", "staging.logeek.dev");
    expect(await resolveSiteOrigin()).toBe("https://staging.logeek.dev");
  });

  it("builds OGP and Twitter summary_large_image metadata pointing to /ogp.png", async () => {
    const metadata = await buildSiteOgpMetadata({
      title: "LoGeek — 作品一覧",
      description: "LoGeekの作品ギャラリー",
      path: "/",
      absoluteTitle: true,
    });
    expect(metadata.title).toEqual({ absolute: "LoGeek — 作品一覧" });
    expect(metadata.openGraph).toMatchObject({
      title: "LoGeek — 作品一覧",
      description: "LoGeekの作品ギャラリー",
      type: "website",
      url: "https://logeek.example/",
      images: [
        {
          url: "https://logeek.example/ogp.png",
          width: 1200,
          height: 630,
          alt: "LoGeek",
        },
      ],
    });
    expect(metadata.twitter).toMatchObject({
      card: "summary_large_image",
      title: "LoGeek — 作品一覧",
      images: ["https://logeek.example/ogp.png"],
    });
  });

  it("keeps relative /ogp.png fallback when request origin cannot be determined", async () => {
    mockHeaders.delete("host");
    const metadata = await buildSiteOgpMetadata({
      title: "技術マップ",
      description: "LoGeekの作品と使われている技術をつなぐ星図",
      path: "/graph",
    });
    expect(metadata.title).toBe("技術マップ");
    expect(metadata.openGraph).toMatchObject({
      images: [{ url: "/ogp.png", width: 1200, height: 630 }],
    });
    expect(metadata.twitter).toMatchObject({
      images: ["/ogp.png"],
    });
  });
});

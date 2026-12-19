import type { Metadata } from "next";
import { headers } from "next/headers";
import { httpUrlSchema } from "@logeek/shared";

export const SITE_OGP_IMAGE_PATH = "/ogp.png";
export const SITE_OGP_WIDTH = 1200;
export const SITE_OGP_HEIGHT = 630;

export async function resolveSiteOrigin(): Promise<string | null> {
  const configured = process.env.NEXT_PUBLIC_SITE_URL;
  if (configured) {
    const parsed = httpUrlSchema.safeParse(configured);
    if (parsed.success) return new URL(parsed.data).origin;
  }
  try {
    const requestHeaders = await headers();
    const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
    if (!host) return null;
    const proto = requestHeaders.get("x-forwarded-proto") === "http" ? "http" : "https";
    const parsed = httpUrlSchema.safeParse(`${proto}://${host}`);
    return parsed.success ? new URL(parsed.data).origin : null;
  } catch {
    return null;
  }
}

export async function buildSiteOgpMetadata({
  title,
  description,
  path,
  absoluteTitle = false,
}: {
  title: string;
  description: string;
  path: string;
  absoluteTitle?: boolean;
}): Promise<Metadata> {
  const origin = await resolveSiteOrigin();
  const ogImageUrl = origin ? `${origin}${SITE_OGP_IMAGE_PATH}` : SITE_OGP_IMAGE_PATH;
  const canonicalUrl = origin ? `${origin}${path}` : undefined;

  return {
    title: absoluteTitle ? { absolute: title } : title,
    description,
    openGraph: {
      title,
      description,
      type: "website",
      ...(canonicalUrl ? { url: canonicalUrl } : {}),
      images: [
        {
          url: ogImageUrl,
          width: SITE_OGP_WIDTH,
          height: SITE_OGP_HEIGHT,
          alt: "LoGeek",
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [ogImageUrl],
    },
  };
}

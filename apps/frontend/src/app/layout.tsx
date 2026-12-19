import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { resolveSiteOrigin } from "@/lib/site-metadata";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const siteOrigin = await resolveSiteOrigin();
  return {
    ...(siteOrigin ? { metadataBase: new URL(siteOrigin) } : {}),
    title: { default: "LoGeek — 作品一覧", template: "%s | LoGeek" },
    description: "LoGeekの作品ギャラリー",
  };
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ja">
      <body className="bg-abyss text-starlight font-sans antialiased blueprint-bg">
        <a className="skip-link" href="#main-content">
          コンテンツへスキップ
        </a>
        <div className="min-h-screen flex flex-col">
          <SiteHeader />
          {children}
        </div>
      </body>
    </html>
  );
}

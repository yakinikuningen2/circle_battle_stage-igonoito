import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "LoGeek Gallery", template: "%s | LoGeek Gallery" },
  description: "LoGeekの作品ギャラリー",
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ja">
      <body>
        <a className="skip-link" href="#main-content">
          コンテンツへスキップ
        </a>
        <SiteHeader />
        {children}
      </body>
    </html>
  );
}

import type { Metadata } from "next";
import { RegisterDialogProvider } from "@/components/register-dialog-provider";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "LoGeek — 作品一覧", template: "%s | LoGeek" },
  description: "LoGeekの作品ギャラリー",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ja">
      <body>
        <a className="skip-link" href="#main-content">
          コンテンツへスキップ
        </a>
        <RegisterDialogProvider>
          <SiteHeader />
          {children}
          <SiteFooter />
        </RegisterDialogProvider>
      </body>
    </html>
  );
}

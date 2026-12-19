import type * as ReactExports from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { LogAuthSession } from "@/lib/log-auth-client";
import { DiscordAccount } from "./discord-account";
import { SiteHeader } from "./site-header";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const serverConfirmedSession = vi.hoisted(() => ({
  value: { authenticated: false } as LogAuthSession | "checking" | "unavailable",
}));
vi.mock("react", async (importOriginal) => {
  const React = await importOriginal<typeof ReactExports>();
  return {
    ...React,
    // Effects don't run during static render. Set the account state as if the
    // existing request to /api/auth/session has already finished.
    useState: (initial: unknown) =>
      React.useState(initial === "checking" ? serverConfirmedSession.value : initial),
  };
});

beforeEach(() => {
  serverConfirmedSession.value = { authenticated: false };
});

it("labels the existing Discord sign-in link ログイン, with its purpose accessible", () => {
  const html = renderToStaticMarkup(<DiscordAccount pathname="/" />);
  expect(html).toMatch(
    /<a href="\/api\/auth\/login"[^>]*aria-label="ログイン：Discordでログイン"[^>]*>ログイン<\/a>/,
  );
});

it("still shows the signed-in name and logout rather than the log link", () => {
  serverConfirmedSession.value = { authenticated: true, displayName: "もみじ" };
  const html = renderToStaticMarkup(<DiscordAccount pathname="/" />);
  expect(html).toContain("もみじ");
  expect(html).toContain("ログアウト");
  expect(html).not.toContain("/api/auth/login");
});

it.each([{ authenticated: false }, "checking", "unavailable"] as const)(
  "keeps gallery navigation visible without offering the gacha for %j",
  (session) => {
    serverConfirmedSession.value = session;
    const html = renderToStaticMarkup(<SiteHeader />);
    expect(html).toContain("作品一覧");
    expect(html).not.toMatch(/<button[^>]*>お題ガシャ<\/button>/);
  },
);

it("places the gacha trigger immediately after the gallery link for a confirmed session", () => {
  serverConfirmedSession.value = { authenticated: true, displayName: "もみじ" };
  const html = renderToStaticMarkup(<SiteHeader />);
  const nav = html.match(/<nav\b[\s\S]*?<\/nav>/)?.[0];
  expect(nav).toMatch(
    /<a[^>]*class="header-nav-item"[^>]*>作品一覧<\/a><div[^>]*><button[^>]*class="header-nav-item"[^>]*>お題ガシャ<\/button>/,
  );
});

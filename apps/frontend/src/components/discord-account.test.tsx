import type * as ReactExports from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { LogAuthSession } from "@/lib/log-auth-client";
import { DiscordAccount } from "./discord-account";

const serverConfirmedSession = vi.hoisted(() => ({
  value: { authenticated: false } as LogAuthSession,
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

it("labels the existing Discord sign-in link log, with its purpose accessible", () => {
  const html = renderToStaticMarkup(<DiscordAccount pathname="/" />);
  expect(html).toMatch(
    /<a href="\/api\/auth\/login"[^>]*aria-label="log：Discordでログイン"[^>]*>log<\/a>/,
  );
});

it("still shows the signed-in name and logout rather than the log link", () => {
  serverConfirmedSession.value = { authenticated: true, displayName: "もみじ" };
  const html = renderToStaticMarkup(<DiscordAccount pathname="/" />);
  expect(html).toContain("もみじ");
  expect(html).toContain("ログアウト");
  expect(html).not.toContain("/api/auth/login");
});

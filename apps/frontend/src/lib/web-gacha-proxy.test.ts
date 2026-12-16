import { expect, it, vi } from "vitest";
import { forwardWebGacha } from "./web-gacha-proxy";

const base = "https://backend.example.test";
const origin = "https://log.example.test";
const cookie = "__Host-log-auth-session=" + "a".repeat(60);
const valid = new Request(origin + "/api/gacha/draw", {
  method: "POST",
  headers: {
    Cookie: cookie + "; tracking=not-forwarded",
    Origin: origin,
    "Content-Type": "application/json",
    "Sec-Fetch-Site": "same-origin",
  },
  body: "{}",
});
it("uses only the existing auth cookie, same origin, approved action and JSON", async () => {
  const send = vi.fn(async () =>
    Response.json({
      displayName: "小鳥",
      prompt: { theme: "猫", format: "Bot", rule: "音が鳴る" },
      ticket: "a".repeat(60),
    }),
  );
  const r = await forwardWebGacha(valid.clone(), "draw", base, send);
  expect(r.status).toBe(200);
  const [url, options] = send.mock.calls[0] as unknown as [URL, RequestInit];
  expect(url.href).toBe(base + "/api/auth/gacha/draw");
  expect(new Headers(options.headers).get("Cookie")).toBe(cookie);
  expect(options.redirect).toBe("manual");
  expect(r.headers.get("cache-control")).toContain("no-store");
});
it("fails closed for cross-site writes, missing cookie, unauthorized action and malformed response", async () => {
  const send = vi.fn(async () => Response.json({ unexpected: true }));
  const other = new Request(valid.clone(), {
    headers: { Origin: "https://unrelated.example.test" },
  });
  expect((await forwardWebGacha(other, "draw", base, send)).status).toBe(403);
  const noCookie = new Request(valid.clone(), {
    headers: { Origin: origin, "Content-Type": "application/json" },
  });
  expect((await forwardWebGacha(noCookie, "draw", base, send)).status).toBe(401);
  expect((await forwardWebGacha(valid.clone(), "logout", base, send)).status).toBe(404);
  expect(send).not.toHaveBeenCalled();
  expect((await forwardWebGacha(valid.clone(), "draw", base, send)).status).toBe(503);
});

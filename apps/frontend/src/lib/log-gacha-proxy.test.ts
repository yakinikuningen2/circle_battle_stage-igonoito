import { describe, expect, it, vi } from "vitest";
import { forwardLogGacha } from "./log-gacha-proxy";
import { makeLogGachaClient } from "./log-gacha-client";

const log = "https://logeek.example.test";
const backend = "https://backend.example.test";
const json = (value: unknown, status = 200) => Response.json(value, { status });

describe("LOG gacha API proxy", () => {
  it("only forwards the confirmed path and authentication cookies", async () => {
    const handler = vi.fn<typeof fetch>().mockResolvedValue(json({ challengeId: "test" }));
    const response = await forwardLogGacha(
      new Request(log + "/api/gacha/confirm?other=x", {
        method: "POST",
        headers: {
          Origin: log,
          Cookie: "__Host-log-gacha-session=test; unrelated=private; log-gacha-state=ignored",
          Authorization: "Bearer irrelevant",
          "Content-Type": "application/json",
        },
        body: '{"ticket":"signed"}',
      }),
      "confirm",
      backend,
      handler,
    );
    const [target, sent] = handler.mock.calls[0];
    expect(String(target)).toBe(backend + "/api/gacha/confirm");
    expect(sent?.body).toBe('{"ticket":"signed"}');
    const headers = new Headers(sent?.headers);
    expect(headers.get("Cookie")).toBe("__Host-log-gacha-session=test");
    expect(headers.get("Authorization")).toBeNull();
    expect(headers.get("Origin")).toBe(log);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("passes OAuth callback state, issuer and both approved Cookie headers without other ones", async () => {
    const headers = new Headers({ Location: "/?gacha=1" });
    headers.append("Set-Cookie", "__Host-log-gacha-state=; Max-Age=0; Path=/; Secure; HttpOnly");
    headers.append(
      "Set-Cookie",
      "__Host-log-gacha-session=test; Max-Age=900; Path=/; Secure; HttpOnly",
    );
    headers.append("Set-Cookie", "not-ours=value; Path=/; Secure; HttpOnly");
    const handler = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 302, headers }));
    const response = await forwardLogGacha(
      new Request(
        log +
          "/api/gacha/callback?code=abc&state=def&iss=https%3A%2F%2Fdiscord.com&returnTo=//other",
      ),
      "callback",
      backend,
      handler,
    );
    const url = new URL(String(handler.mock.calls[0][0]));
    expect(url.searchParams.get("iss")).toBe("https://discord.com");
    expect(url.searchParams.has("returnTo")).toBe(false);
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(response.headers.get("Location")).toBe("/?gacha=1");
  });

  it("handles Next dev loopback normalization without changing the actual browser Origin", async () => {
    const context = "http://localhost:3247";
    const browser = "http://127.0.0.1:3247";
    const handler = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { Location: browser + "/?gacha=1" } }),
      )
      .mockResolvedValueOnce(json({ ok: true }));
    const callback = await forwardLogGacha(
      new Request(context + "/api/gacha/callback"),
      "callback",
      backend,
      handler,
    );
    expect(callback.headers.get("Location")).toBe("/?gacha=1");
    const request = (origin: string) =>
      new Request(context + "/api/gacha/draw", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: "{}",
      });
    expect((await forwardLogGacha(request(browser), "draw", backend, handler)).status).toBe(200);
    expect(new Headers(handler.mock.calls[1][1]?.headers).get("Origin")).toBe(browser);
    expect(
      (await forwardLogGacha(request("http://127.0.0.1:4444"), "draw", backend, handler)).status,
    ).toBe(403);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("permits only Discord's OAuth authorize endpoint for off-site redirects", async () => {
    const oauth = "https://discord.com/oauth2/authorize?state=test";
    const handler = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: oauth } }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://discord.com.evil.example/authorize" },
        }),
      );
    const request = new Request(log + "/api/gacha/login");
    expect(
      (await forwardLogGacha(request, "login", backend, handler)).headers.get("Location"),
    ).toBe(oauth);
    expect((await forwardLogGacha(request, "login", backend, handler)).status).toBe(502);
  });

  it("rejects a cross-origin write and unapproved actions without touching the backend", async () => {
    const handler = vi.fn<typeof fetch>();
    const response = await forwardLogGacha(
      new Request(log + "/api/gacha/confirm", {
        method: "POST",
        headers: { Origin: "https://unrelated.example.test", "Content-Type": "application/json" },
        body: "{}",
      }),
      "confirm",
      backend,
      handler,
    );
    expect(response.status).toBe(403);
    expect(
      (
        await forwardLogGacha(
          new Request(log + "/api/gacha/internal"),
          "internal",
          backend,
          handler,
        )
      ).status,
    ).toBe(404);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("LOG gacha browser requests", () => {
  it("sends the server ticket only, and a failed notification is not mistaken for a failed write", async () => {
    const handler = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        json({ prompt: { theme: "猫", format: "Bot", rule: "音が鳴る" }, ticket: "signed" }),
      )
      .mockResolvedValueOnce(json({ challengeId: "active", notification: "failed" }));
    const client = makeLogGachaClient(handler);
    const { ticket } = await client.draw();
    await expect(client.confirm(ticket)).resolves.toEqual({
      challengeId: "active",
      notification: "failed",
    });
    expect(handler.mock.calls[1][0]).toBe("/api/gacha/confirm");
    expect(handler.mock.calls[1][1]?.body).toBe('{"ticket":"signed"}');
  });
});

import { describe, expect, it, vi } from "vitest";
import { makeLogAuthClient, readAuthNotice } from "./log-auth-client";
import { forwardLogAuth } from "./log-auth-proxy";

const frontend = "https://log.example.test";
const backend = "https://backend.example.test";
const request = (path: string, init?: RequestInit) =>
  new Request(frontend + "/api/auth/" + path, init);

describe("LOG auth proxy", () => {
  it("relays only the expected OAuth redirect and state cookie", async () => {
    const oauth = "https://discord.com/oauth2/authorize?state=test";
    const headers = new Headers({ Location: oauth });
    headers.append("Set-Cookie", "__Host-log-auth-state=test; Path=/; HttpOnly; Secure");
    headers.append("Set-Cookie", "unrelated=private; Path=/; HttpOnly; Secure");
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 303, headers }));
    const response = await forwardLogAuth(request("login"), "login", backend, upstream);
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(oauth);
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(upstream.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("relays a home callback without auth inputs in the return URL", async () => {
    const headers = new Headers({ Location: frontend + "/" });
    headers.append("Set-Cookie", "__Host-log-auth-state=; Path=/; HttpOnly; Secure; Max-Age=0");
    headers.append("Set-Cookie", "__Host-log-auth-session=new; Path=/; HttpOnly; Secure");
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 303, headers }));
    const response = await forwardLogAuth(
      request("callback?code=abc&state=def&unrelated=extra", {
        headers: { Cookie: "__Host-log-auth-state=current; unrelated=private" },
      }),
      "callback",
      backend,
      upstream,
    );
    const [target, options] = upstream.mock.calls[0];
    expect(new URL(String(target)).searchParams.toString()).toBe("code=abc&state=def");
    expect(new Headers(options?.headers).get("Cookie")).toBe("__Host-log-auth-state=current");
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("returns the visitor to the public gallery when auth is down", async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ error: "offline" }, { status: 503 }));
    const disabled = await forwardLogAuth(request("login"), "login", undefined, upstream);
    expect(upstream).not.toHaveBeenCalled();
    expect(disabled.headers.get("Location")).toBe("/?authError=unavailable");
    const unavailable = await forwardLogAuth(request("callback"), "callback", backend, upstream);
    expect(unavailable.headers.get("Location")).toBe("/?authError=unavailable");
  });

  it("passes allowlisted callback failure reasons to the public gallery", async () => {
    const upstream = vi.fn<typeof fetch>();
    for (const error of ["signin", "forbidden"] as const) {
      upstream.mockResolvedValueOnce(
        new Response(null, {
          status: 303,
          headers: { Location: frontend + "/?authError=" + error },
        }),
      );
      const response = await forwardLogAuth(request("callback"), "callback", backend, upstream);
      expect(response.headers.get("Location")).toBe("/?authError=" + error);
      expect(response.status).toBe(303);
    }
  });

  it("does not forward an unapproved endpoint, wrong method, or externally sourced logout", async () => {
    const upstream = vi.fn<typeof fetch>();
    expect((await forwardLogAuth(request("unknown"), "unknown", backend, upstream)).status).toBe(
      404,
    );
    expect((await forwardLogAuth(request("logout"), "logout", backend, upstream)).status).toBe(405);
    const logout = request("logout", {
      method: "POST",
      headers: { Origin: "https://other.example.test", "Content-Type": "application/json" },
      body: "{}",
    });
    expect((await forwardLogAuth(logout, "logout", backend, upstream)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns only display name and signed-in state to the browser", async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        authenticated: true,
        displayName: "現役メンバー",
        privateValue: "internal",
      }),
    );
    const response = await forwardLogAuth(request("session"), "session", backend, upstream);
    expect(await response.json()).toEqual({ authenticated: true, displayName: "現役メンバー" });
  });

  it("preserves logout cookie clearing for a same-origin request", async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json(
        { authenticated: false },
        {
          headers: {
            "Set-Cookie": "__Host-log-auth-session=; Path=/; HttpOnly; Secure; Max-Age=0",
          },
        },
      ),
    );
    const logout = request("logout", {
      method: "POST",
      headers: { Origin: frontend, "Content-Type": "application/json" },
      body: "{}",
    });
    const response = await forwardLogAuth(logout, "logout", backend, upstream);
    expect(await response.json()).toEqual({ authenticated: false });
    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get("Origin")).toBe(frontend);
  });
});

describe("LOG auth browser contract", () => {
  it("keeps unrelated gallery query and hash while consuming a harmless auth reason", () => {
    const notice = readAuthNotice(new URL(frontend + "/?gacha=1&authError=forbidden#main-content"));
    expect(notice?.message).toContain("現役LoGeekメンバー");
    expect(notice?.path).toBe("/?gacha=1#main-content");
    expect(readAuthNotice(new URL(frontend + "/?authError=unknown"))?.message).toBe("");
    expect(readAuthNotice(new URL(frontend + "/"))).toBeNull();
  });

  it("can restore the guest state on expiration and send same-origin logout", async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ authenticated: true, displayName: "LoGeek" }))
      .mockResolvedValueOnce(Response.json({ authenticated: false }))
      .mockResolvedValueOnce(Response.json({ authenticated: false }));
    const client = makeLogAuthClient(upstream);
    expect(await client.session()).toEqual({ authenticated: true, displayName: "LoGeek" });
    expect(await client.session()).toEqual({ authenticated: false });
    await expect(client.logout()).resolves.toBeUndefined();
    expect(upstream.mock.calls[2][0]).toBe("/api/auth/logout");
    expect(upstream.mock.calls[2][1]).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      body: "{}",
    });
  });
});

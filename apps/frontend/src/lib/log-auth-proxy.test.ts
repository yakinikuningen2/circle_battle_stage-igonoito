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

  it("relays only allowlisted callback fields in the body and leaves both URLs clean", async () => {
    const headers = new Headers({ Location: frontend + "/" });
    headers.append("Set-Cookie", "__Host-log-auth-state=; Path=/; HttpOnly; Secure; Max-Age=0");
    headers.append("Set-Cookie", "__Host-log-auth-session=new; Path=/; HttpOnly; Secure");
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 303, headers }));
    const response = await forwardLogAuth(
      request("callback?code=abc&state=def&iss=https%3A%2F%2Fdiscord.com&error_description=extra", {
        headers: { Cookie: "__Host-log-auth-state=current; unrelated=private" },
      }),
      "callback",
      backend,
      upstream,
    );
    const [target, options] = upstream.mock.calls[0];
    expect(String(target)).toBe(backend + "/api/auth/callback");
    expect(options?.method).toBe("POST");
    expect(JSON.parse(String(options?.body))).toEqual({
      code: "abc",
      state: "def",
      iss: "https://discord.com",
    });
    expect(new Headers(options?.headers).get("Origin")).toBe(frontend);
    expect(new Headers(options?.headers).get("Content-Type")).toBe("application/json");
    expect(new Headers(options?.headers).get("Cookie")).toBe("__Host-log-auth-state=current");
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("preserves the browser's loopback origin when Next dev canonicalizes the request URL", async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(null, { status: 303, headers: { Location: "http://127.0.0.1:3000/" } }),
      );
    const callback = new Request("http://localhost:3000/api/auth/callback?state=test", {
      headers: { Host: "127.0.0.1:3000" },
    });
    const response = await forwardLogAuth(callback, "callback", backend, upstream);
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get("Origin")).toBe(
      "http://127.0.0.1:3000",
    );
    expect(response.headers.get("Location")).toBe("/");
  });

  it("does not relay duplicate or overlong callback fields", async () => {
    const upstream = vi.fn<typeof fetch>();
    for (const query of ["state=first&state=second", "code=" + "x".repeat(513)]) {
      const response = await forwardLogAuth(
        request("callback?" + query),
        "callback",
        backend,
        upstream,
      );
      expect(response.headers.get("Location")).toBe("/?authError=signin");
      expect(response.headers.getSetCookie()).toEqual([]);
    }
    expect(upstream).not.toHaveBeenCalled();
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

  it("clears only the two first-party auth cookies without an available Backend", async () => {
    const upstream = vi.fn<typeof fetch>();
    for (const [origin, prefix, secure] of [
      [frontend, "__Host-log-auth-", true],
      ["http://localhost:3000", "log-auth-", false],
    ] as const) {
      const logout = new Request(origin + "/api/auth/logout", {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-origin",
        },
        body: "{}",
      });
      const response = await forwardLogAuth(logout, "logout", undefined, upstream);
      expect(await response.json()).toEqual({ authenticated: false });
      expect(response.headers.getSetCookie()).toEqual(
        ["state", "session"].map(
          (kind) =>
            `${prefix}${kind}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
        ),
      );
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not expire cookies on an invalid logout body", async () => {
    const upstream = vi.fn<typeof fetch>();
    for (const body of ['{"action": "logout"}', "[]", "{", "{}", " ".repeat(1025)]) {
      const logout = request("logout", {
        method: "POST",
        headers: {
          Origin: frontend,
          "Content-Type": "application/json",
          ...(body === "{}" ? { "Sec-Fetch-Site": "cross-site" } : {}),
        },
        body,
      });
      const response = await forwardLogAuth(logout, "logout", backend, upstream);
      expect(response.status).toBe(body === "{}" ? 403 : 400);
      expect(response.headers.has("Set-Cookie")).toBe(false);
    }
    expect(upstream).not.toHaveBeenCalled();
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

  it("reports an unavailable session separately from a verified guest, then can recover", async () => {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "unavailable" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ authenticated: true, displayName: "LoGeek" }))
      .mockResolvedValueOnce(Response.json({ authenticated: false }));
    const client = makeLogAuthClient(upstream);
    await expect(client.session()).rejects.toThrow("LOG session request failed");
    await expect(client.session()).resolves.toEqual({ authenticated: true, displayName: "LoGeek" });
    await expect(client.session()).resolves.toEqual({ authenticated: false });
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

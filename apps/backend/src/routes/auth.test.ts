import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { createLogAuthTokens, readDiscordAuthConfig } from "../services/discord-auth";
import { createPostReadService } from "../services/post-read-service";
import { workerRuntimeEnvReader, type BackendBindings } from "../types/bindings";

const origin = "https://log.example.test";
const appId = "100000000000000001";
const guildId = "100000000000000002";
const roleId = "100000000000000003";
const person = "100000000000000004";
const other = "100000000000000005";
const postId = "8bae4652-f892-4c9f-9da6-822b31af1432";
const issuer = "https://discord.com";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture(logOrigin = origin) {
  const env: BackendBindings = {
    LOG_WEB_ORIGIN: logOrigin,
    LOG_AUTH_SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    DISCORD_CLIENT_ID: appId,
    DISCORD_CLIENT_SECRET: "mock-app-secret",
    DISCORD_BOT_TOKEN: "mock-bot-secret",
    DISCORD_GUILD_ID: guildId,
    DISCORD_ACTIVE_MEMBER_ROLE_ID: roleId,
  };
  const post = {
    id: postId,
    title: "公開作品",
    url: "https://example.test/",
    comment: "",
    status: "published" as const,
    createdAt: new Date(),
    updatedAt: new Date(),
    ogpImageUrl: null,
    tagName: null,
  };
  const app = createApp({
    envReader: workerRuntimeEnvReader,
    postReadService: createPostReadService({
      findLatestPostRows: async () => [post],
      findPublicPostRowsById: async () => [post],
    }),
  });
  const controls = {
    memberStatus: 200,
    pending: false,
    memberId: person,
    memberRoles: [roleId],
    discordApp: appId,
    discordScopes: ["identify"],
    redirectResponse: false,
  };
  const api = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    const path = new URL(url).pathname;
    if (path === "/api/v10/oauth2/token")
      return controls.redirectResponse
        ? Response.redirect(issuer + "/oauth2/authorize")
        : Response.json({ access_token: "mock-access", refresh_token: "mock-refresh" });
    if (path === "/api/v10/oauth2/@me")
      return Response.json({
        user: { id: person },
        application: { id: controls.discordApp },
        scopes: controls.discordScopes,
      });
    if (path === "/api/v10/guilds/" + guildId + "/members/" + person)
      return Response.json(
        {
          roles: controls.memberRoles,
          pending: controls.pending,
          nick: " 小鳥 ",
          user: { id: controls.memberId, username: "test-user", global_name: "global-name" },
        },
        { status: controls.memberStatus },
      );
    throw new Error("Unexpected mock Discord API operation");
  });
  vi.stubGlobal("fetch", api);

  const request = (path: string, init?: RequestInit) => app.request(path, init, env);
  const get = (name: string, cookie = "") => request("/api/auth/" + name, { headers: { cookie } });
  const getCookie = (res: Response, name: string) =>
    res.headers.getSetCookie().find((cookie) => cookie.includes(name + "=")) ?? "";
  const begin = async () => {
    const res = await get("login?returnTo=https://example.test/no");
    const link = new URL(res.headers.get("Location")!);
    const stateCookie = getCookie(res, "log-auth-state");
    return {
      res,
      link,
      state: link.searchParams.get("state")!,
      stateCookie,
      browserCookie: stateCookie.split(";", 1)[0],
    };
  };
  const callback = (
    state: string,
    cookie: string,
    fields: Record<string, string> = { code: "mock-code" },
  ) =>
    request("/api/auth/callback", {
      method: "POST",
      headers: { Cookie: cookie, Origin: logOrigin, "Content-Type": "application/json" },
      body: JSON.stringify({ ...fields, state }),
    });
  const authorize = async () => {
    const start = await begin();
    const res = await callback(start.state, start.browserCookie);
    expect(res.headers.get("Location")).toBe(logOrigin + "/");
    const sessionCookie = getCookie(res, "log-auth-session");
    expect(sessionCookie).toBeTruthy();
    return {
      ...start,
      callbackResponse: res,
      sessionCookie,
      cookie: sessionCookie.split(";", 1)[0],
    };
  };
  const logout = (cookie: string, source = logOrigin) =>
    request("/api/auth/logout", {
      method: "POST",
      headers: { Cookie: cookie, Origin: source, "Content-Type": "application/json" },
      body: "{}",
    });
  return { env, controls, api, request, get, begin, callback, authorize, logout };
}

describe("LOG共通のDiscord認証", () => {
  it("allows anonymous gallery reads and fails closed when the required role is not configured", async () => {
    const t = fixture();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    delete t.env.DISCORD_ACTIVE_MEMBER_ROLE_ID;
    expect((await t.request("/api/posts")).status).toBe(200);
    expect((await t.request("/api/posts/" + postId)).status).toBe(200);
    expect(await (await t.get("session")).json()).toEqual({ authenticated: false });
    expect((await t.get("login")).status).toBe(503);
    expect(t.api).not.toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain("mock-app-secret");
  });

  it.each([
    { logOrigin: origin, mode: "missing", prefix: "__Host-" },
    { logOrigin: "http://127.0.0.1:3251", mode: "invalid", prefix: "" },
  ])(
    "keeps a recoverable session with $mode auth configuration",
    async ({ logOrigin, mode, prefix }) => {
      const t = fixture(logOrigin);
      const { cookie, browserCookie, state } = await t.authorize();
      expect(cookie.startsWith(prefix + "log-auth-session=")).toBe(true);
      t.api.mockClear();
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      if (mode === "missing") delete t.env.DISCORD_ACTIVE_MEMBER_ROLE_ID;
      else t.env.DISCORD_ACTIVE_MEMBER_ROLE_ID = "invalid-role";

      const result = await t.get("session", "unrelated=1; " + cookie);
      expect(result.status).toBe(503);
      expect(result.headers.get("Cache-Control")).toBe("private, no-store");
      expect(result.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(result.headers.getSetCookie()).toHaveLength(0);
      expect(await result.json()).toMatchObject({ error: { code: "INTERNAL_SERVER_ERROR" } });
      const guest = await t.get("session", browserCookie);
      expect(guest.status).toBe(200);
      expect(await guest.json()).toEqual({ authenticated: false });
      expect((await t.get("login")).status).toBe(503);
      expect((await t.callback(state, browserCookie)).status).toBe(503);
      expect((await t.logout(cookie)).status).toBe(503);
      expect((await t.request("/api/posts")).status).toBe(200);
      expect((await t.request("/api/posts/" + postId)).status).toBe(200);
      expect(t.api).not.toHaveBeenCalled();
      expect(JSON.stringify(errors.mock.calls)).not.toContain(cookie.split("=", 2)[1]);

      t.env.DISCORD_ACTIVE_MEMBER_ROLE_ID = roleId;
      expect(await (await t.get("session", cookie)).json()).toEqual({
        authenticated: true,
        displayName: "小鳥",
      });
      expect((await t.logout(cookie)).status).toBe(200);
      expect(await (await t.get("session")).json()).toEqual({ authenticated: false });
    },
  );

  it("uses approved OAuth redirect, state and PKCE; session exposes only the display name", async () => {
    const t = fixture();
    const { res, link, stateCookie, callbackResponse, sessionCookie, cookie } = await t.authorize();
    expect(res.status).toBe(303);
    expect(link.href).toContain(issuer + "/oauth2/authorize?");
    expect(link.searchParams.get("scope")).toBe("identify");
    expect(link.searchParams.get("redirect_uri")).toBe(origin + "/api/auth/callback");
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect(link.searchParams.has("returnTo")).toBe(false);
    expect(link.href).not.toContain("mock-app-secret");
    const body = t.api.mock.calls[0][1].body as URLSearchParams;
    expect(body.get("code")).toBe("mock-code");
    const verifier = body.get("code_verifier")!;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(link.searchParams.get("code_challenge")).toBe(Buffer.from(digest).toString("base64url"));
    expect(t.api.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      "/api/v10/oauth2/token",
      "/api/v10/oauth2/@me",
      "/api/v10/guilds/" + guildId + "/members/" + person,
    ]);
    expect(callbackResponse.headers.getSetCookie()).toHaveLength(2);
    expect(callbackResponse.headers.get("Cache-Control")).toBe("private, no-store");
    for (const [cookieHeader, maxAge] of [
      [stateCookie, 300],
      [sessionCookie, 1800],
    ] as const) {
      for (const attr of [
        "__Host-log-auth-",
        "Secure",
        "HttpOnly",
        "SameSite=Lax",
        "Path=/",
        "Max-Age=" + maxAge,
      ])
        expect(cookieHeader).toContain(attr);
      expect(cookieHeader).not.toMatch(/Domain=|mock-access|mock-bot-secret|mock-refresh/);
    }
    const session = await t.get("session", cookie);
    expect(session.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await session.json()).toEqual({ authenticated: true, displayName: "小鳥" });
  });

  it.each(["nonmember", "no-role", "pending", "wrong-app", "wrong-user", "wrong-scope"] as const)(
    "denies the callback without storing an identity for %s",
    async (kind) => {
      const t = fixture();
      if (kind === "nonmember") t.controls.memberStatus = 404;
      if (kind === "no-role") t.controls.memberRoles = [];
      if (kind === "pending") t.controls.pending = true;
      if (kind === "wrong-app") t.controls.discordApp = other;
      if (kind === "wrong-user") t.controls.memberId = other;
      if (kind === "wrong-scope") t.controls.discordScopes = [];
      const { state, browserCookie } = await t.begin();
      const res = await t.callback(state, browserCookie);
      expect(res.headers.get("Location")).toBe(origin + "/?authError=forbidden");
      expect(res.headers.getSetCookie()).toHaveLength(2);
      expect(res.headers.getSetCookie().every((value) => value.includes("Max-Age=0"))).toBe(true);
      expect(await (await t.get("session")).json()).toEqual({ authenticated: false });
    },
  );

  it("treats cancellation and bad browser state safely without contacting Discord", async () => {
    const t = fixture();
    const { state, browserCookie } = await t.begin();
    const unmatched = await t.callback("unmatched", browserCookie);
    expect(unmatched.headers.get("Location")).toBe(origin + "/?authError=signin");
    expect(unmatched.headers.getSetCookie()).toHaveLength(0);
    const cancelled = await t.callback(state, browserCookie, { error: "access_denied" });
    expect(cancelled.headers.get("Location")).toBe(origin + "/?authError=signin");
    expect(cancelled.headers.getSetCookie().every((value) => value.includes("Max-Age=0"))).toBe(
      true,
    );
    const wrongIssuer = await t.callback(state, browserCookie, {
      code: "mock-code",
      iss: "https://example.test",
    });
    expect(wrongIssuer.headers.get("Location")).toBe(origin + "/?authError=signin");
    expect(wrongIssuer.headers.getSetCookie()).toHaveLength(2);
    expect(t.api).not.toHaveBeenCalled();
  });

  it("accepts only a bounded JSON callback from the configured Web origin", async () => {
    const t = fixture();
    const { state, browserCookie } = await t.begin();
    const path = "/api/auth/callback";
    const body = JSON.stringify({ state, code: "mock-code" });
    const headers = {
      Cookie: browserCookie,
      Origin: origin,
      "Content-Type": "application/json",
    };
    const reject = async (res: Response, status: number) => {
      expect(res.status).toBe(status);
      expect(res.headers.getSetCookie()).toHaveLength(0);
      expect(await res.text()).not.toMatch(/mock-code|mock-app-secret/);
    };
    await reject(await t.get("callback", browserCookie), 404);
    await reject(
      await t.request(path + "?source=unexpected", { method: "POST", headers, body }),
      400,
    );
    await reject(
      await t.request(path, {
        method: "POST",
        headers: { ...headers, Origin: "https://other.example.test" },
        body,
      }),
      403,
    );
    await reject(
      await t.request(path, {
        method: "POST",
        headers: { ...headers, "Content-Type": "text/plain" },
        body,
      }),
      400,
    );
    for (const invalid of [
      "{",
      "null",
      JSON.stringify({ state, code: ["mock-code"] }),
      JSON.stringify({ state, code: "mock-code", error_description: "should not be accepted" }),
    ])
      await reject(await t.request(path, { method: "POST", headers, body: invalid }), 400);
    await reject(await t.request(path, { method: "POST", headers, body: " ".repeat(16_385) }), 413);
    expect(t.api).not.toHaveBeenCalled();
  });

  it("does not follow a redirect returned by a provider endpoint", async () => {
    const t = fixture();
    t.controls.redirectResponse = true;
    const { state, browserCookie } = await t.begin();
    const res = await t.callback(state, browserCookie);
    expect(res.headers.get("Location")).toBe(origin + "/?authError=unavailable");
    expect(t.api).toHaveBeenCalledTimes(1);
  });

  it("handles short-lived state and sessions without refreshing their expiry", async () => {
    vi.useFakeTimers();
    const t = fixture();
    const start = await t.begin();
    vi.setSystemTime(Date.now() + 301_000);
    expect((await t.callback(start.state, start.browserCookie)).headers.get("Location")).toContain(
      "authError=signin",
    );
    expect(t.api).not.toHaveBeenCalled();
    const { cookie } = await t.authorize();
    vi.setSystemTime(Date.now() + 1_799_000);
    expect(await (await t.get("session", cookie)).json()).toEqual({
      authenticated: true,
      displayName: "小鳥",
    });
    vi.setSystemTime(Date.now() + 1000);
    expect(await (await t.get("session", cookie)).json()).toEqual({ authenticated: false });
  });

  it("clears shared browser cookies on same-origin logout, then an existing tab sees a guest", async () => {
    const t = fixture();
    const { cookie } = await t.authorize();
    expect((await t.logout(cookie, "https://other.example.test")).status).toBe(403);
    const res = await t.logout(cookie);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(res.headers.getSetCookie()).toHaveLength(2);
    expect(res.headers.getSetCookie().every((value) => value.includes("Max-Age=0"))).toBe(true);
    // The browser (including already-open tabs) applies these response cookies.
    const browserHeaders = res.headers
      .getSetCookie()
      .map((line) => line.split(";", 1)[0])
      .join("; ");
    expect(await (await t.get("session", browserHeaders)).json()).toEqual({ authenticated: false });
  });

  it("does not accept login-state cookies as identities, or session cookies for a different environment", async () => {
    const t = fixture();
    const { browserCookie, cookie } = await t.authorize();
    const config = readDiscordAuthConfig(t.env)!;
    const tokens = await createLogAuthTokens(config);
    const token = (header: string) => header.slice(header.indexOf("=") + 1);
    expect(await tokens.readSession(token(browserCookie))).toBeNull();
    expect(await tokens.readSession(token(cookie))).toEqual({
      discordId: person,
      displayName: "小鳥",
    });
    t.env.DISCORD_ACTIVE_MEMBER_ROLE_ID = other;
    expect(await (await t.get("session", cookie)).json()).toEqual({ authenticated: false });
  });
});

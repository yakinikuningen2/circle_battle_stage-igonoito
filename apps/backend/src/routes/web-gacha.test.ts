import type { GachaState } from "@logeek/shared";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { workerRuntimeEnvReader } from "../types/bindings";

const origin = "https://log.example.test";
const guild = "100000000000000001";
const channel = "100000000000000002";
const role = "100000000000000003";
const appId = "100000000000000004";
const person = "100000000000000005";
const other = "100000000000000006";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// A single in-memory pg row per fixture. Serializing the runner models the row
// lock while the tests separately assert that the real SQL takes FOR UPDATE.
function fixture() {
  const sql: string[] = [];
  const rows = new Map<string, Pick<GachaState, "history" | "active">>();
  const query = async ({ text }: { text: string }, params: unknown[]) => {
    sql.push(text);
    if (text.startsWith('update "gacha_players"')) {
      rows.set(String(params.at(-1)), {
        history: JSON.parse(String(params[0])),
        active: JSON.parse(String(params[1])),
      });
    }
    if (text.startsWith('select "active"'))
      return { rows: [...rows.values()].flatMap(({ active }) => (active ? [[active]] : [])) };
    if (text.startsWith("select")) {
      const id = String(params[0]);
      const row = rows.get(id);
      return { rows: [[id, row?.history ?? [], row?.active ?? null, 0, null, null]] };
    }
    return { rows: [] };
  };
  const db = drizzle({ query } as unknown as Pool);
  let pending = Promise.resolve();
  const app = createApp({
    envReader: workerRuntimeEnvReader,
    resolveDbRunner: () => (fn) => {
      const result = pending.then(() => fn(db));
      pending = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  });
  const broadcastPostEvent = vi.fn();
  const env = {
    LOG_WEB_ORIGIN: origin,
    LOG_GACHA_SECRET: String(crypto.randomUUID()),
    DISCORD_CLIENT_ID: appId,
    DISCORD_CLIENT_SECRET: "test-client-secret",
    DISCORD_BOT_TOKEN: "test-bot-token",
    DISCORD_GUILD_ID: guild,
    DISCORD_ALLOWED_CHANNEL_ID: channel,
    DISCORD_ALLOWED_ROLE_ID: role,
    POST_BROADCAST_HUB: { idFromName: () => 1, get: () => ({ broadcastPostEvent }) },
  };
  const actor = { id: person, username: "user", avatar: "a".repeat(32) };
  const controls = {
    member: { user: actor, roles: [role], nick: "小鳥", pending: false },
    guildMemberStatus: 200,
    app: appId,
    targetGuild: guild,
    noticeStatus: 200,
    noticeRedirect: false,
    noticeRetries: [] as number[],
    timeout: false,
    tokenRedirect: false,
    user: person,
  };
  const notices: Record<string, unknown>[] = [];
  const api = vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname.replace("/api/v10", "");
    if (init.redirect !== "manual") throw new Error("Discord fetch must reject redirects manually");
    if (path === "/oauth2/token" && controls.tokenRedirect)
      return Response.redirect("https://example.test/");
    if (path === "/oauth2/token")
      return Response.json({
        access_token: "mock-discord-access",
        refresh_token: "mock-discord-refresh",
      });
    if (path === "/oauth2/@me")
      return Response.json({
        application: { id: controls.app },
        scopes: ["identify"],
        user: { id: controls.user, username: "kotorisan" },
      });
    if (path === "/guilds/" + guild + "/members/" + controls.user)
      return Response.json(controls.member, { status: controls.guildMemberStatus });
    if (path === "/channels/" + channel)
      return Response.json({ id: channel, guild_id: controls.targetGuild });
    if (path === "/channels/" + channel + "/messages") {
      notices.push(JSON.parse(String(init.body)));
      if (controls.timeout)
        throw new Error("private upstream error with " + env.DISCORD_BOT_TOKEN + " for " + person);
      if (controls.noticeRedirect) return Response.redirect("https://example.test/");
      const status = controls.noticeRetries.shift() ?? controls.noticeStatus;
      return Response.json({ id: other }, { status, headers: { "Retry-After": "0.05" } });
    }
    throw new Error("Unexpected Discord endpoint");
  });
  vi.stubGlobal("fetch", api);
  const get = (path: string, cookie = "") =>
    app.request("/api/gacha/" + path, { headers: { cookie } }, env);
  const post = (path: string, cookie: string, body: unknown = {}, requestOrigin = origin) =>
    app.request(
      "/api/gacha/" + path,
      {
        method: "POST",
        headers: { origin: requestOrigin, cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      env,
    );
  async function begin() {
    const result = await get("login?returnTo=https://wrong.invalid/path");
    const location = new URL(result.headers.get("location")!);
    const state = location.searchParams.get("state")!;
    const cookie = result.headers.get("set-cookie")!.split(";")[0];
    return { cookie, state, location, result };
  }
  const callback = (state: string, cookie: string, extra = "") =>
    get("callback?code=abc&state=" + state + extra, cookie);
  async function login() {
    const { state, cookie } = await begin();
    const result = await callback(state, cookie);
    expect(result.headers.get("location")).toBe(origin + "/?gacha=1");
    const session = result.headers
      .getSetCookie()
      .find((value) => value.includes("log-gacha-session="))!;
    return session.split(";")[0];
  }
  async function draw(cookie: string) {
    const result = await post("draw", cookie);
    expect(result.status).toBe(200);
    return (await result.json()) as {
      displayName: string;
      accountRevision: string;
      ticket: string;
      prompt: { theme: string; format: string; rule: string };
    };
  }
  const confirm = (cookie: string, ticket: string) => post("confirm", cookie, { ticket });
  const list = async () => (await app.request("/api/activity/challenges", {}, env)).json();
  return {
    env,
    controls,
    api,
    sql,
    broadcastPostEvent,
    notices,
    get,
    post,
    begin,
    callback,
    login,
    draw,
    confirm,
    list,
  };
}

describe("LOG Web: Discord 本人確認", () => {
  it("uses fixed HTTPS redirects, identity scope, PKCE and opaque HttpOnly cookies", async () => {
    const t = fixture();
    const { cookie, state, location, result } = await t.begin();
    expect(location.origin).toBe("https://discord.com");
    expect(location.searchParams.get("scope")).toBe("identify");
    expect(location.searchParams.get("redirect_uri")).toBe(origin + "/api/gacha/callback");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const attrs = result.headers.get("set-cookie")!;
    for (const attr of ["__Host-log-gacha-state=", "HttpOnly", "Path=/", "Secure", "SameSite=Lax"])
      expect(attrs).toContain(attr);
    const callback = await t.callback(
      state,
      cookie,
      "&iss=https%3A%2F%2Fdiscord.com&returnTo=https://wrong.invalid",
    );
    expect(callback.headers.get("location")).toBe(origin + "/?gacha=1");
    const verifier = (t.api.mock.calls[0][1].body as URLSearchParams).get("code_verifier")!;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    expect(Buffer.from(digest).toString("base64url")).toBe(
      location.searchParams.get("code_challenge"),
    );
    const headers = callback.headers.getSetCookie();
    expect(headers).toHaveLength(2);
    expect(headers[0]).toContain("Max-Age=0");
    expect(headers[1]).toContain("__Host-log-gacha-session=");
    expect(headers.join("")).not.toMatch(
      /mock-discord|test-client-secret|test-bot-token|100000000000000005/,
    );
    const session = await t.get("session", headers[1].split(";")[0]);
    expect(session.headers.get("cache-control")).toContain("no-store");
    expect(await session.json()).toEqual({
      authenticated: true,
      displayName: "小鳥",
      accountRevision: expect.any(String),
      activeChallenge: null,
    });
    const logout = await t.post("logout", headers[1].split(";")[0]);
    expect(logout.headers.getSetCookie().every((v) => v.includes("Max-Age=0"))).toBe(true);
  });
  it("rejects missing and wrong state, incorrect issuer, denial and expiry before OAuth", async () => {
    const t = fixture();
    const { state, cookie } = await t.begin();
    for (const res of [
      await t.callback("bad", cookie),
      await t.callback(state, ""),
      await t.callback(state, cookie, "&iss=https%3A%2F%2Fwrong.invalid"),
      await t.callback(state, cookie, "&error=access_denied"),
    ]) {
      expect(res.headers.get("location")).toBe(origin + "/?gacha=1&gachaError=signin");
    }
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 301000);
    expect((await t.callback(state, cookie)).headers.get("location")).toContain(
      "gachaError=signin",
    );
    expect(t.api).not.toHaveBeenCalled();
  });
  it.each(["wrong-user", "pending", "missing-role", "not-a-member"])(
    "authenticates owner identity but denies drawing for %s",
    async (kind) => {
      const t = fixture();
      if (kind === "not-a-member") t.controls.guildMemberStatus = 404;
      if (kind === "wrong-user") t.controls.member.user.id = other;
      if (kind === "pending") t.controls.member.pending = true;
      if (kind === "missing-role") t.controls.member.roles = [];
      const cookie = await t.login();
      expect((await t.post("draw", cookie)).status).toBe(403);
      expect(t.sql).toHaveLength(0);
    },
  );
  it.each(["wrong-app", "redirect"])(
    "rejects invalid OAuth provider response: %s",
    async (kind) => {
      const t = fixture();
      const { cookie, state } = await t.begin();
      if (kind === "wrong-app") t.controls.app = other;
      if (kind === "redirect") t.controls.tokenRedirect = true;
      const result = await t.callback(state, cookie);
      expect(result.headers.get("location")).toContain("gachaError=");
      expect(result.headers.get("set-cookie")).not.toContain("log-gacha-session");
      if (kind === "redirect") expect(t.api).toHaveBeenCalledTimes(1);
    },
  );
  it("does not use process.env or allow an insecure origin on Workers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = fixture();
    t.env.LOG_WEB_ORIGIN = "http://log.example.test";
    expect((await t.get("login")).status).toBe(503);
    t.env.LOG_WEB_ORIGIN = origin;
    t.env.LOG_GACHA_SECRET = "";
    expect((await t.get("login")).status).toBe(503);
    expect(t.api).not.toHaveBeenCalled();
  });
});

describe("LOG Web: 決定だけを公開", () => {
  it("draws privately, then starts exactly once across parallel confirms and retries", async () => {
    const t = fixture();
    const cookie = await t.login();
    const discard = await t.draw(cookie);
    const { prompt, ticket } = await t.draw(cookie);
    expect(ticket).not.toBe(discard.ticket);
    expect(Object.keys(prompt).sort()).toEqual(["format", "rule", "theme"]);
    expect(t.sql.every((query) => query.startsWith("select"))).toBe(true);
    expect(t.notices).toHaveLength(0);
    expect(t.broadcastPostEvent).not.toHaveBeenCalled();
    expect(await t.list()).toEqual([]);

    const results = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const res = await t.confirm(cookie, ticket);
        expect(res.status).toBe(200);
        return (await res.json()) as { challengeId: string; notification: string };
      }),
    );
    const id = results[0].challengeId;
    expect(results.every((r) => r.challengeId === id)).toBe(true);
    expect(results.filter((r) => r.notification === "sent")).toHaveLength(1);
    expect(results.filter((r) => r.notification === "already_started")).toHaveLength(4);
    expect(t.sql.filter((q) => q.startsWith('update "gacha_players"'))).toHaveLength(1);
    expect(t.sql.filter((q) => q.includes("for update"))).toHaveLength(5);
    expect(t.broadcastPostEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "challenges.changed" }),
    );
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]).toMatchObject({
      allowed_mentions: { parse: [] },
      enforce_nonce: true,
      nonce: id.replaceAll("-", "").slice(0, 24),
    });
    expect(String(t.notices[0].content)).toContain(
      [prompt.theme, prompt.format, prompt.rule].join(" × "),
    );
    expect(JSON.stringify(t.notices)).not.toContain(person);
    const list = await t.list();
    expect(list).toEqual([expect.objectContaining({ ...prompt, id, displayName: "小鳥" })]);
    expect(JSON.stringify(list)).not.toContain(person);
    expect((await t.confirm(cookie, discard.ticket)).status).toBe(409);
    expect((await t.post("draw", cookie)).status).toBe(409);
    expect(t.notices).toHaveLength(1);
  });
  it("requires the exact LOG origin, JSON, valid session, and a server-issued ticket bound to this login", async () => {
    const t = fixture();
    expect((await t.post("draw", "")).status).toBe(401);
    expect((await t.confirm("", "candidate")).status).toBe(401);
    expect(t.api).not.toHaveBeenCalled();
    expect(t.sql).toHaveLength(0);
    const cookie = await t.login();
    expect((await t.post("draw", cookie, {}, "https://other.example.test")).status).toBe(403);
    expect((await t.post("draw", cookie, { level: "chaos" })).status).toBe(400);
    const { ticket } = await t.draw(cookie);
    expect((await t.post("confirm", cookie, { ticket, discordId: other })).status).toBe(400);
    expect((await t.post("confirm", cookie, { ticket, prompt: { theme: "fake" } })).status).toBe(
      400,
    );
    expect((await t.confirm(cookie, "bad" + ticket)).status).toBe(409);
    expect((await t.confirm(await t.login(), ticket)).status).toBe(409);
    t.controls.user = other;
    t.controls.member.user.id = other;
    expect((await t.confirm(await t.login(), ticket)).status).toBe(409);
    expect(t.sql.every((q) => q.startsWith("select"))).toBe(true);
    expect(t.notices).toHaveLength(0);
  });
  it.each(["not-a-member", "missing-role", "pending"] as const)(
    "denies direct draw and confirm for an authenticated but ineligible user: %s",
    async (kind) => {
      const t = fixture();
      const cookie = await t.login();
      const { ticket } = await t.draw(cookie);
      const existingReads = t.sql.length;
      if (kind === "not-a-member") t.controls.guildMemberStatus = 404;
      if (kind === "missing-role") t.controls.member.roles = [];
      if (kind === "pending") t.controls.member.pending = true;
      expect((await t.post("draw", cookie)).status).toBe(403);
      expect((await t.confirm(cookie, ticket)).status).toBe(403);
      expect((await t.confirm(cookie, "candidate")).status).toBe(403);
      expect(t.sql).toHaveLength(existingReads);
      expect(t.notices).toHaveLength(0);
      expect(t.broadcastPostEvent).not.toHaveBeenCalled();
    },
  );
  it("revalidates membership at decision, expires tickets and sessions without registering", async () => {
    const t = fixture();
    const cookie = await t.login();
    const { ticket } = await t.draw(cookie);
    t.controls.member.roles = [];
    expect((await t.confirm(cookie, ticket)).status).toBe(403);
    t.controls.member.roles = [role];
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 901000);
    expect((await t.confirm(cookie, ticket)).status).toBe(409);
    vi.setSystemTime(Date.now() + 901000);
    expect((await t.confirm(cookie, ticket)).status).toBe(401);
    expect(t.sql.every((q) => q.startsWith("select"))).toBe(true);
  });
  it("binds the name disclosed on draw to the actual name at decision", async () => {
    const t = fixture();
    const cookie = await t.login();
    t.controls.member.nick = "白鳥";
    const { ticket, displayName } = await t.draw(cookie);
    expect(displayName).toBe("白鳥");
    t.controls.member.nick = "つばめ";
    expect((await t.confirm(cookie, ticket)).status).toBe(409);
    expect(await t.list()).toEqual([]);
    expect(t.notices).toHaveLength(0);
  });

  it("lets only the OAuth owner retire an identified challenge, even after losing access", async () => {
    const t = fixture();
    const cookie = await t.login();
    const { ticket, accountRevision } = await t.draw(cookie);
    const { challengeId } = (await (await t.confirm(cookie, ticket)).json()) as {
      challengeId: string;
    };
    t.controls.user = other;
    t.controls.member.user.id = other;
    const otherCookie = await t.login();
    const otherSession = (await (await t.get("session", otherCookie)).json()) as {
      accountRevision: string;
    };
    expect(
      await t.post("retire", otherCookie, {
        challengeId,
        accountRevision: otherSession.accountRevision,
      }),
    ).toHaveProperty("status", 409);
    t.controls.user = person;
    t.controls.member.user.id = person;
    t.controls.guildMemberStatus = 404;
    const ownerCookie = await t.login();
    const ownerSession = (await (await t.get("session", ownerCookie)).json()) as {
      activeChallenge: { id: string };
      accountRevision: string;
    };
    expect(ownerSession.activeChallenge.id).toBe(challengeId);
    expect((await t.post("retire", ownerCookie, { challengeId, accountRevision })).status).toBe(
      409,
    );
    const input = { challengeId, accountRevision: ownerSession.accountRevision };
    expect(await (await t.post("retire", ownerCookie, input)).json()).toEqual({ retired: true });
    expect((await t.post("retire", ownerCookie, input)).status).toBe(409);
    expect(await t.list()).toEqual([]);
    expect(t.notices).toHaveLength(1);
    expect(t.broadcastPostEvent).toHaveBeenCalledTimes(2);
  });

  it.each([429, 503])("retries a transient %s with the same enforced nonce", async (status) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = fixture();
    t.controls.noticeRetries = [status, 200];
    const cookie = await t.login();
    const { ticket } = await t.draw(cookie);
    expect(await (await t.confirm(cookie, ticket)).json()).toMatchObject({ notification: "sent" });
    expect(t.notices).toHaveLength(2);
    expect(t.notices[0]).toEqual(t.notices[1]);
    expect(t.sql.filter((q) => q.startsWith('update "gacha_players"'))).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["channel-mismatch", "verify_target", "target_mismatch", 0],
    ["rejected", "send", "http_failure", 1],
    ["uncertain", "send", "request_failed", 2],
    ["redirect", "send", "redirect_rejected", 1],
    ["rate-limited", "send", "rate_limited", 2],
  ] as const)(
    "logs one sanitized terminal failure and does not drop the challenge or notify on replay: %s",
    async (kind, stage, reason, attempts) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const t = fixture();
      if (kind === "channel-mismatch") t.controls.targetGuild = other;
      if (kind === "rejected") t.controls.noticeStatus = 403;
      if (kind === "uncertain") t.controls.timeout = true;
      if (kind === "redirect") t.controls.noticeRedirect = true;
      if (kind === "rate-limited") t.controls.noticeStatus = 429;
      const cookie = await t.login();
      const { ticket, prompt } = await t.draw(cookie);
      const result = await t.confirm(cookie, ticket);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ notification: "failed" });
      expect(await (await t.confirm(cookie, ticket)).json()).toMatchObject({
        notification: "already_started",
      });
      expect(await t.list()).toEqual([expect.objectContaining(prompt)]);
      expect(t.notices).toHaveLength(attempts);
      if (attempts === 2) expect(t.notices[0]).toEqual(t.notices[1]);
      expect(t.broadcastPostEvent).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls).toEqual([
        [
          {
            event: "web_gacha_discord_notice_failed",
            outcome: "failed",
            stage,
            reason,
            attempts,
          },
        ],
      ]);
    },
  );
});

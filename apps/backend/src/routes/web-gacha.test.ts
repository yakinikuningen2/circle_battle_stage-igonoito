import {
  GACHA_RULE_GROUPS,
  webGachaPool,
  webGachaPromptSchema,
  webGachaDraftResponseSchema,
  webGachaDraftSchema,
  type GachaState,
} from "@logeek/shared";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { createLogAuthTokens, readDiscordAuthConfig } from "../services/discord-auth";
import { decideWebGacha, prepareWebGacha } from "../services/web-gacha";
import { workerRuntimeEnvReader, type BackendBindings } from "../types/bindings";

const user = "100000000000000004",
  other = "100000000000000005";
const role = "100000000000000003",
  guild = "100000000000000002";
const origin = "https://log.example.test";
const member = { displayName: "小鳥", avatar: null };
const empty: GachaState = { history: [], active: null, completedPostId: null };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function fixture() {
  const broadcastPostEvent = vi.fn();
  const env: BackendBindings = {
    LOG_WEB_ORIGIN: origin,
    LOG_AUTH_SESSION_SECRET: crypto.randomUUID(),
    DISCORD_CLIENT_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "mock-client",
    DISCORD_BOT_TOKEN: "mock-bot",
    DISCORD_GUILD_ID: guild,
    DISCORD_ACTIVE_MEMBER_ROLE_ID: role,
    POST_BROADCAST_HUB: {
      idFromName: () => ({ toString: () => "mock" }),
      get: () => ({
        fetch: async () => new Response(null),
        broadcastPostEvent,
      }),
    },
  };
  let history: GachaState["history"] = [];
  let active: GachaState["active"] = null;
  const sql: string[] = [];
  const db = drizzle({
    query: async ({ text }: { text: string }, params: unknown[]) => {
      sql.push(text);
      if (text.startsWith('update "gacha_players"')) {
        active = JSON.parse(String(params[1]));
        history = JSON.parse(String(params[0]));
      }
      if (text.startsWith('select "active"')) return { rows: active ? [[active]] : [] };
      if (text.startsWith("select")) return { rows: [[user, history, active, 0, null, null]] };
      return { rows: [] };
    },
  } as unknown as Pool);
  let latest = Promise.resolve();
  const app = createApp({
    envReader: workerRuntimeEnvReader,
    resolveDbRunner: () => (fn) => {
      const result = latest.then(() => fn(db));
      latest = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  });
  const flags = { roles: [role], pending: false, upstream: 200 };
  const discord = vi.fn(async (url: string) => {
    expect(url).toBe("https://discord.com/api/v10/guilds/" + guild + "/members/" + user);
    if (flags.upstream !== 200)
      return Response.json(
        { code: flags.upstream === 404 ? 10007 : 0 },
        { status: flags.upstream },
      );
    return Response.json({
      roles: flags.roles,
      pending: flags.pending,
      nick: member.displayName,
      user: { username: "fixture", id: user },
    });
  });
  vi.stubGlobal("fetch", discord);
  const login = async (discordId = user) => {
    const tokens = await createLogAuthTokens(readDiscordAuthConfig(env)!);
    return (
      "__Host-log-auth-session=" +
      (await tokens.issue("session", { discordId, displayName: member.displayName }, 1800))
    );
  };
  const post = (
    action: string,
    cookie: string,
    data: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(
      "/api/auth/gacha/" + action,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, Origin: origin, ...headers },
        body: JSON.stringify(data),
      },
      env,
    );
  return {
    post,
    login,
    sql,
    discord,
    flags,
    broadcastPostEvent,
    list: async () => (await app.request("/api/activity/challenges", {}, env)).json(),
  };
}

it("uses exactly the new catalog, not categories as difficulty pools or weights", () => {
  expect(webGachaPool.theme.join("、")).toBe(
    "食べ物、睡眠、猫、お金、時間、暇、天気、運、音、数字、言葉、課題、遅刻、二度寝、言い訳、忘れ物、やる気、休日、買い物、ギャンブル、なぞなぞ",
  );
  expect(webGachaPool.format).toEqual(["Webアプリ", "ゲーム", "Bot"]);
  expect(GACHA_RULE_GROUPS.map(({ label }) => label)).toEqual(["演出・デザイン", "機能・体験"]);
  expect(webGachaPool.rule.join("、")).toBe(
    "絵文字を使う、色は3色まで、音が鳴る、誰かと共有できる、使うたびに記録が残る、ランダムに変化する、時間によって変わる、入力した内容が結果に反映される、外部の情報を取り込む、使う人によって結果が変わる、何かを集められる、他の人の結果と比べられる、使うほど変化する",
  );
  const random = vi.spyOn(Math, "random");
  for (const [i, rule] of webGachaPool.rule.entries()) {
    random.mockReturnValue((i + 0.5) / webGachaPool.rule.length);
    expect(prepareWebGacha(empty).draw.rule).toBe(rule);
  }
});
it("accepts a prior Web response or signed draft through rollout, not as a fresh item", () => {
  const old = { theme: "スマホ", format: "楽器", rule: "音が鳴る" };
  const draft = prepareWebGacha(empty);
  expect(webGachaPromptSchema.safeParse(old).success).toBe(false);
  expect(
    webGachaDraftResponseSchema.parse({ prompt: old, ticket: "x".repeat(50), displayName: "小鳥" })
      .prompt,
  ).toEqual(old);
  const previous = webGachaDraftSchema.parse({ ...draft, draw: { ...draft.draw, ...old } });
  expect(decideWebGacha(empty, previous, member, new Date()).active).toMatchObject(old);
  expect(
    webGachaDraftSchema.safeParse({ ...draft, draw: { ...draft.draw, rule: "未定義の条件" } })
      .success,
  ).toBe(false);
});
it("draws and confirms new topic choices over the authenticated Web route", async () => {
  const f = fixture();
  const cookie = await f.login();
  vi.spyOn(Math, "random").mockReturnValue(0.999);
  const drawn = await f.post("draw", cookie, {});
  expect(drawn.status).toBe(200);
  const { prompt, ticket } = await drawn.json();
  expect(prompt).toEqual({ theme: "なぞなぞ", format: "Bot", rule: "使うほど変化する" });
  const confirmed = await f.post("confirm", cookie, { ticket });
  expect(confirmed.status).toBe(200);
  expect(await confirmed.json()).toMatchObject(prompt);
});
it("reads only until decision; repeated and concurrent clicks publish only one challenge", async () => {
  const f = fixture(),
    cookie = await f.login();
  const draw = await f.post("draw", cookie, {});
  expect(draw.status).toBe(200);
  const { prompt, ticket } = await draw.json();
  expect(Object.keys(prompt).sort()).toEqual(["format", "rule", "theme"]);
  expect(f.sql.every((q) => q.startsWith("select"))).toBe(true);
  expect(await f.list()).toEqual([]);
  expect(f.discord).toHaveBeenCalledTimes(1);
  const all = await Promise.all(
    Array.from({ length: 5 }, () => f.post("confirm", cookie, { ticket })),
  );
  expect(all.every((res) => res.status === 200)).toBe(true);
  const values = await Promise.all(all.map((res) => res.json()));
  expect(values.every((v) => v.id === values[0].id)).toBe(true);
  expect(values[0]).toMatchObject({ ...prompt, displayName: member.displayName });
  expect(f.sql.filter((q) => q.startsWith('update "gacha_players"'))).toHaveLength(1);
  expect(f.sql.filter((q) => q.includes("for update"))).toHaveLength(5);
  expect(f.broadcastPostEvent).toHaveBeenCalledTimes(1);
  expect(f.discord).toHaveBeenCalledTimes(6);
  expect(await f.list()).toEqual(values.slice(0, 1));
  expect(JSON.stringify(values)).not.toContain(user);
});
it("rejects missing login, wrong origin, switched account, fabricated tickets and lost roles", async () => {
  const f = fixture(),
    cookie = await f.login();
  expect((await f.post("draw", "", {})).status).toBe(401);
  expect((await f.post("draw", cookie, {}, { Origin: "https://wrong.example.test" })).status).toBe(
    403,
  );
  expect((await f.post("draw", cookie, {}, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
  expect((await f.post("draw", cookie, { theme: "fabricated" })).status).toBe(400);
  const { ticket } = await (await f.post("draw", cookie, {})).json();
  expect((await f.post("confirm", await f.login(other), { ticket })).status).toBe(409);
  expect((await f.post("confirm", await f.login(), { ticket })).status).toBe(409);
  expect((await f.post("confirm", cookie, { ticket: "x".repeat(80) })).status).toBe(409);
  expect((await f.post("confirm", cookie, { ticket, discordId: other })).status).toBe(400);
  f.flags.roles = [];
  const response = await f.post("confirm", cookie, { ticket });
  expect(response.status).toBe(403);
  expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
  expect(f.sql.every((q) => q.startsWith("select"))).toBe(true);
  expect(f.broadcastPostEvent).not.toHaveBeenCalled();
});
it.each([
  ["lost role", { roles: [] }, 403],
  ["pending membership", { pending: true }, 403],
  ["removed member", { upstream: 404 }, 403],
  ["Discord unavailable", { upstream: 503 }, 503],
] as const)("fails closed before drawing from the DB with %s", async (_cause, flags, status) => {
  const f = fixture();
  const cookie = await f.login();
  Object.assign(f.flags, flags);
  const response = await f.post("draw", cookie, {});
  expect(response.status).toBe(status);
  expect((await response.json()).ticket).toBeUndefined();
  if (status === 403) expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
  else expect(response.headers.has("Set-Cookie")).toBe(false);
  expect(f.sql).toHaveLength(0);
  expect(f.broadcastPostEvent).not.toHaveBeenCalled();
});
it("does not draw when live membership times out", async () => {
  const f = fixture();
  const cookie = await f.login();
  f.discord.mockRejectedValueOnce(new Error("mock timeout"));
  const response = await f.post("draw", cookie, {});
  expect(response.status).toBe(503);
  expect((await response.json()).ticket).toBeUndefined();
  expect(f.sql).toHaveLength(0);
});
it("invalidates an already consumed ticket after challenge completion", () => {
  const draft = prepareWebGacha(empty);
  const r = decideWebGacha(empty, draft, member, new Date());
  const completed = {
    ...empty,
    history: r.history.map((item) => ({ ...item, consumed: true as const })),
  };
  expect(() => decideWebGacha(completed, draft, member, new Date())).toThrow();
});

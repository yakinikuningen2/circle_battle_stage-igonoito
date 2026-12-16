import { discordIdSchema, drawGachaPrompt } from "@logeek/shared";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { AppError } from "../errors/app-error";
import { readGacha, retireWebChallenge, startWebChallenge } from "../services/gacha";
import {
  announceStart,
  exchangeDiscordCode,
  getChallenger,
  readWebGachaConfig,
  redirectUri,
  type WebGachaConfig,
} from "../services/web-gacha-discord";
import { webDraftSchema } from "../services/web-gacha-draft";
import { codeChallenge, randomToken, webTokens } from "../services/web-gacha-tokens";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";
import { publishChallenges } from "./activity";

const stateSchema = z.object({ state: z.string(), verifier: z.string() }).strict();
const sessionSchema = z
  .object({ user: discordIdSchema, id: z.string().uuid(), displayName: z.string() })
  .strict();
const ticketSchema = z
  .object({
    user: discordIdSchema,
    session: z.string().uuid(),
    displayName: z.string(),
    draft: webDraftSchema,
  })
  .strict();
const empty = z.object({}).strict();
const confirmation = z.object({ ticket: z.string().min(1).max(4096) }).strict();
const retirement = z
  .object({ challengeId: z.string().uuid(), accountRevision: z.string().uuid() })
  .strict();
const stateTTL = 5 * 60;
const sessionTTL = 30 * 60;
const draftTTL = 15 * 60;

type WebEnv = BackendAppEnv & {
  Variables: { cfg: WebGachaConfig; tokens: Awaited<ReturnType<typeof webTokens>> };
};

function cookies(c: Context<WebEnv>) {
  const secure = c.var.cfg.LOG_WEB_ORIGIN.startsWith("https://");
  const prefix = secure ? "__Host-log-gacha-" : "log-gacha-";
  return {
    get: (kind: "state" | "session") => getCookie(c, prefix + kind),
    set: (kind: "state" | "session", value = "", maxAge = 0) =>
      setCookie(c, prefix + kind, value, {
        httpOnly: true,
        secure,
        path: "/",
        sameSite: "Lax",
        maxAge,
      }),
  };
}

const readSession = (c: Context<WebEnv>) =>
  c.var.tokens.read("session", cookies(c).get("session"), sessionSchema);
async function requireSession(c: Context<WebEnv>) {
  const session = await readSession(c);
  if (!session)
    throw new AppError({
      statusCode: 401,
      code: "UNAUTHORIZED",
      message: "Discordでログインしてください。",
    });
  return session;
}

export function createWebGachaRoutes(
  envReader: RuntimeEnvReader,
  resolve?: (env: BackendBindings | undefined) => DbRunner,
) {
  const routes = new Hono<WebEnv>();
  const db = (c: Context<WebEnv>) => (resolve ? resolve(c.env) : runWithNodeDb);

  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    const cfg = readWebGachaConfig(envReader.getWebGacha?.(c.env));
    if (c.req.method === "POST") {
      if (c.req.header("Origin") !== cfg.LOG_WEB_ORIGIN)
        throw new AppError({
          statusCode: 403,
          code: "FORBIDDEN",
          message: "LOGから操作してください。",
        });
      if (!/^application\/json(?:;|$)/i.test(c.req.header("Content-Type") ?? ""))
        throw new AppError({ statusCode: 400, code: "BAD_REQUEST", message: "JSONが必要です。" });
    }
    c.set("cfg", cfg);
    c.set("tokens", await webTokens(cfg));
    await next();
  });
  routes.use("*", bodyLimit({ maxSize: 8192 }));

  routes.get("/login", async (c) => {
    const { cfg, tokens } = c.var;
    const state = randomToken();
    const verifier = randomToken();
    cookies(c).set("state", await tokens.issue("state", { state, verifier }, stateTTL), stateTTL);
    const query = new URLSearchParams({
      client_id: cfg.DISCORD_CLIENT_ID,
      redirect_uri: redirectUri(cfg),
      response_type: "code",
      scope: "identify",
      state,
      code_challenge_method: "S256",
      code_challenge: await codeChallenge(verifier),
    });
    return c.redirect("https://discord.com/oauth2/authorize?" + query.toString());
  });

  routes.get("/callback", async (c) => {
    const { cfg, tokens } = c.var;
    const jar = cookies(c);
    const redirect = cfg.LOG_WEB_ORIGIN + "/?gacha=1";
    const fail = (error: "forbidden" | "signin" | "unavailable") =>
      c.redirect(redirect + "&gachaError=" + error);
    const saved = await tokens.read("state", jar.get("state"), stateSchema);
    const { code, state, iss, error } = c.req.query();
    jar.set("state");
    if (
      error ||
      !saved ||
      saved.state !== state ||
      !code ||
      code.length > 512 ||
      (iss !== undefined && iss !== "https://discord.com")
    )
      return fail("signin");
    try {
      const user = await exchangeDiscordCode(cfg, code, saved.verifier);
      if (!user) return fail("signin");
      // Login identifies the owner; only drawing/starting requires current membership.
      // An owner who has lost access can still retire a published challenge.
      let { displayName } = user;
      try {
        ({ displayName } = await getChallenger(cfg, user.id));
      } catch (e) {
        if (!(e instanceof AppError) || e.statusCode !== 403) throw e;
      }
      const session = await tokens.issue(
        "session",
        { user: user.id, displayName, id: crypto.randomUUID() },
        sessionTTL,
      );
      jar.set("session", session, sessionTTL);
      return c.redirect(redirect);
    } catch (e) {
      return fail(e instanceof AppError && e.statusCode === 403 ? "forbidden" : "unavailable");
    }
  });

  routes.get("/session", async (c) => {
    const session = await readSession(c);
    if (!session) return c.json({ authenticated: false });
    const { active } = await db(c)((client) => readGacha(client, session.user));
    const activeChallenge = active
      ? {
          id: active.id,
          theme: active.theme,
          format: active.format,
          rule: active.rule,
          startedAt: active.startedAt,
        }
      : null;
    return c.json({
      authenticated: true,
      displayName: session.displayName,
      accountRevision: session.id,
      activeChallenge,
    });
  });
  routes.post("/logout", async (c) => {
    validateInput(empty, await parseJsonBody(c));
    cookies(c).set("session");
    cookies(c).set("state");
    return c.json({ authenticated: false });
  });

  routes.post("/draw", async (c) => {
    const session = await requireSession(c);
    validateInput(empty, await parseJsonBody(c));
    const { displayName } = await getChallenger(c.var.cfg, session.user);
    // Reads only: a discarded draw never creates a player or publishes an event.
    const state = await db(c)((client) => readGacha(client, session.user));
    if (state.active)
      throw new AppError({
        statusCode: 409,
        code: "CONFLICT",
        message: "開発中の挑戦があります。ガチャを開き直して確認してください。",
      });
    const previous = state.history[0];
    const draw = { id: crypto.randomUUID(), ...drawGachaPrompt() };
    const draft = webDraftSchema.parse({
      draw,
      previous: previous?.id ?? null,
      previousConsumed: previous?.consumed === true,
      completedPostId: state.completedPostId,
    });
    const ticket = await c.var.tokens.issue(
      "ticket",
      { user: session.user, session: session.id, displayName, draft },
      draftTTL,
    );
    const { theme, format, rule } = draw;
    return c.json({
      prompt: { theme, format, rule },
      ticket,
      displayName,
      accountRevision: session.id,
    });
  });

  routes.post("/confirm", async (c) => {
    const session = await requireSession(c);
    const input = validateInput(confirmation, await parseJsonBody(c));
    const claims = await c.var.tokens.read("ticket", input.ticket, ticketSchema);
    if (!claims || claims.user !== session.user || claims.session !== session.id)
      throw new AppError({
        statusCode: 409,
        code: "CONFLICT",
        message: "お題の有効期限が切れました。もう一度引いてください。",
      });
    const challenger = await getChallenger(c.var.cfg, session.user);
    const result = await db(c)((client) =>
      startWebChallenge(client, session.user, claims.draft, challenger, claims.displayName),
    );
    const challengeId = result.active.id;
    if (!result.started) return c.json({ challengeId, notification: "already_started" });
    publishChallenges(c);
    const notification = await announceStart(c.var.cfg, result.active, challenger);
    return c.json({ challengeId, notification });
  });

  routes.post("/retire", async (c) => {
    const session = await requireSession(c);
    const { challengeId, accountRevision } = validateInput(retirement, await parseJsonBody(c));
    if (session.id !== accountRevision)
      throw new AppError({
        statusCode: 409,
        code: "CONFLICT",
        message: "ログイン中のアカウントが変わりました。ガチャを開き直してください。",
      });
    await db(c)((client) => retireWebChallenge(client, session.user, challengeId));
    publishChallenges(c);
    return c.json({ retired: true });
  });

  return routes;
}

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { AppError } from "../errors/app-error";
import {
  authenticateDiscordMember,
  codeChallenge,
  createLogAuthTokens,
  randomToken,
  readDiscordAuthConfig,
  redirectUri,
} from "../services/discord-auth";
import type { BackendAppEnv, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

const stateSeconds = 5 * 60;
const sessionSeconds = 30 * 60;
const empty = z.object({}).strict();
const callbackBody = z
  .object({
    code: z.string().max(512).optional(),
    state: z.string().max(1024).optional(),
    error: z.string().max(128).optional(),
    iss: z.string().max(1024).optional(),
  })
  .strict();

function cookies(c: Context<BackendAppEnv>, origin: string) {
  const secure = origin.startsWith("https://");
  const prefix = secure ? "__Host-log-auth-" : "log-auth-";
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

const unavailable = () =>
  new AppError({
    statusCode: 503,
    code: "INTERNAL_SERVER_ERROR",
    message: "Discordログインを利用できません。",
  });

export function createDiscordAuthRoutes(envReader: RuntimeEnvReader) {
  const routes = new Hono<BackendAppEnv>();
  const getConfig = (c: Context<BackendAppEnv>) =>
    readDiscordAuthConfig(envReader.getDiscordAuth?.(c.env));

  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  routes.get("/login", async (c) => {
    const config = getConfig(c);
    if (!config) throw unavailable();
    const tokens = await createLogAuthTokens(config);
    const state = randomToken();
    const verifier = randomToken();
    cookies(c, config.LOG_WEB_ORIGIN).set(
      "state",
      await tokens.issue("state", { state, verifier }, stateSeconds),
      stateSeconds,
    );
    const query = new URLSearchParams({
      client_id: config.DISCORD_CLIENT_ID,
      redirect_uri: redirectUri(config),
      response_type: "code",
      scope: "identify",
      state,
      code_challenge_method: "S256",
      code_challenge: await codeChallenge(verifier),
    });
    return c.redirect("https://discord.com/oauth2/authorize?" + query.toString(), 303);
  });

  // The browser's Discord callback is GET on the Web origin. That server relays
  // approved fields as JSON so Backend invocation logs do not include OAuth data in the URL.
  routes.post("/callback", bodyLimit({ maxSize: 16_384 }), async (c) => {
    const config = getConfig(c);
    if (!config) throw unavailable();
    if (c.req.header("Origin") !== config.LOG_WEB_ORIGIN)
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "LOGから操作してください。",
      });
    if (
      new URL(c.req.url).search ||
      !/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")
    )
      throw new AppError({ statusCode: 400, code: "BAD_REQUEST", message: "JSONが必要です。" });
    const parsed = callbackBody.safeParse(await parseJsonBody(c));
    if (!parsed.success)
      throw new AppError({ statusCode: 400, code: "BAD_REQUEST", message: "入力値が不正です。" });

    const { code, state, error, iss } = parsed.data;
    const tokens = await createLogAuthTokens(config);
    const jar = cookies(c, config.LOG_WEB_ORIGIN);
    const root = config.LOG_WEB_ORIGIN + "/";
    const saved = await tokens.readState(jar.get("state"));
    // An unmatched or expired callback must not clear another tab's login/state.
    if (!saved || saved.state !== state) return c.redirect(root + "?authError=signin", 303);
    jar.set("state");
    const fail = (reason: "signin" | "forbidden" | "unavailable") => {
      // After a genuine OAuth attempt, never leave an older profile signed in
      // under the failed attempt's identity.
      jar.set("session");
      return c.redirect(root + "?authError=" + reason, 303);
    };
    if (error !== undefined || !code || (iss !== undefined && iss !== "https://discord.com"))
      return fail("signin");

    try {
      const result = await authenticateDiscordMember(config, code, saved.verifier);
      if (result.status !== "authenticated") return fail(result.status);
      const token = await tokens.issue("session", result.identity, sessionSeconds);
      jar.set("session", token, sessionSeconds);
      return c.redirect(root, 303);
    } catch {
      // No upstream response, identity, request secret or authorization code is logged.
      return fail("unavailable");
    }
  });

  routes.get("/session", async (c) => {
    const config = getConfig(c);
    if (!config) {
      // The previous login can still have a Cookie while this Worker is unconfigured.
      // Only check the two known names; do not read or decrypt either value.
      if (/(?:^|;)\s*(?:__Host-)?log-auth-session=/.test(c.req.header("Cookie") ?? ""))
        throw unavailable();
      return c.json({ authenticated: false });
    }
    const tokens = await createLogAuthTokens(config);
    const identity = await tokens.readSession(cookies(c, config.LOG_WEB_ORIGIN).get("session"));
    return c.json(
      identity
        ? { authenticated: true, displayName: identity.displayName }
        : { authenticated: false },
    );
  });

  routes.post("/logout", bodyLimit({ maxSize: 1024 }), async (c) => {
    const config = getConfig(c);
    if (!config) throw unavailable();
    if (c.req.header("Origin") !== config.LOG_WEB_ORIGIN)
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "LOGから操作してください。",
      });
    if (!/^application\/json(?:;|$)/i.test(c.req.header("Content-Type") ?? ""))
      throw new AppError({ statusCode: 400, code: "BAD_REQUEST", message: "JSONが必要です。" });
    validateInput(empty, await parseJsonBody(c));
    const jar = cookies(c, config.LOG_WEB_ORIGIN);
    jar.set("session");
    jar.set("state");
    return c.json({ authenticated: false });
  });

  return routes;
}

import {
  webGachaDrawInputSchema,
  webGachaConfirmInputSchema,
  webGachaConfirmResponseSchema,
  webGachaDraftResponseSchema,
} from "@logeek/shared";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { AppError } from "../errors/app-error";
import {
  codeChallenge,
  createLogAuthTokens,
  readDiscordAuthConfig,
  readDiscordActiveMember,
} from "../services/discord-auth";
import { readGacha } from "../services/gacha";
import { prepareWebGacha, startWebGacha, staleWebGacha } from "../services/web-gacha";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";
import { publishChallengeChanged } from "./activity";

const unauthorized = () =>
  new AppError({
    statusCode: 401,
    code: "UNAUTHORIZED",
    message: "Discordでログインしてください。",
  });
const unavailable = () =>
  new AppError({
    statusCode: 503,
    code: "INTERNAL_SERVER_ERROR",
    message: "挑戦の権限を確認できませんでした。",
  });
const forbidden = (message: string) =>
  new AppError({ statusCode: 403, code: "FORBIDDEN", message });
export function createWebGachaRoutes(
  envReader: RuntimeEnvReader,
  resolve?: (env: BackendBindings | undefined) => DbRunner,
) {
  const routes = new Hono<BackendAppEnv>();
  const db = (c: Context<BackendAppEnv>) => resolve?.(c.env) ?? runWithNodeDb;
  async function loggedIn(c: Context<BackendAppEnv>) {
    const config = readDiscordAuthConfig(envReader.getDiscordAuth?.(c.env));
    if (!config) throw unavailable();
    const fetchSite = c.req.header("Sec-Fetch-Site");
    if (
      c.req.header("Origin") !== config.LOG_WEB_ORIGIN ||
      (fetchSite && fetchSite !== "same-origin")
    ) {
      throw forbidden("LOGから操作してください。");
    }
    if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")) {
      throw new AppError({ statusCode: 400, code: "BAD_REQUEST", message: "JSONが必要です。" });
    }
    const secure = config.LOG_WEB_ORIGIN.startsWith("https://");
    const key = (secure ? "__Host-" : "") + "log-auth-session";
    const session = getCookie(c, key);
    if (!session) throw unauthorized();
    const tokens = await createLogAuthTokens(config);
    const identity = await tokens.readSession(session);
    if (!identity) throw unauthorized();
    return {
      config,
      identity,
      tokens,
      sessionKey: await codeChallenge(session),
      clear: () =>
        setCookie(c, key, "", { path: "/", httpOnly: true, sameSite: "Lax", secure, maxAge: 0 }),
    };
  }

  async function requireActiveMember(
    c: Context<BackendAppEnv>,
    viewer: Awaited<ReturnType<typeof loggedIn>>,
  ) {
    const { config, identity, clear } = viewer;
    let member;
    try {
      member = await readDiscordActiveMember(config, identity.discordId);
    } catch {
      throw unavailable();
    }
    if (!member) {
      clear();
      return c.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "指定のDiscordサーバーと現役生ロールを確認してください。",
          },
        },
        403,
      );
    }
    // The display name must be the one the user saw when agreeing to public listing.
    if (member.displayName !== identity.displayName) {
      clear();
      return c.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: "Discordの表示名が変わりました。再ログインしてください。",
          },
        },
        401,
      );
    }
    return member;
  }

  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  routes.post("/draw", bodyLimit({ maxSize: 1024 }), async (c) => {
    const viewer = await loggedIn(c);
    const { identity, tokens, sessionKey } = viewer;
    validateInput(webGachaDrawInputSchema, await parseJsonBody(c));
    const member = await requireActiveMember(c, viewer);
    if (member instanceof Response) return member;
    const draft = prepareWebGacha(await db(c)((client) => readGacha(client, identity.discordId)));
    const { theme, format, rule } = draft.draw;
    return c.json(
      webGachaDraftResponseSchema.parse({
        prompt: { theme, format, rule },
        displayName: identity.displayName,
        ticket: await tokens.issue("gacha-draft", { sessionKey, draft }, 15 * 60),
      }),
    );
  });
  routes.post("/confirm", bodyLimit({ maxSize: 8192 }), async (c) => {
    const viewer = await loggedIn(c);
    const { identity, tokens, sessionKey } = viewer;
    const { ticket } = validateInput(webGachaConfirmInputSchema, await parseJsonBody(c));
    const result = await tokens.readGachaDraft(ticket);
    if (!result || result.sessionKey !== sessionKey) throw staleWebGacha();
    const member = await requireActiveMember(c, viewer);
    if (member instanceof Response) return member;
    const { active, started } = await db(c)((client) =>
      startWebGacha(client, identity.discordId, result.draft, member),
    );
    if (started) publishChallengeChanged(c);
    return c.json(
      webGachaConfirmResponseSchema.parse({ ...active, displayName: member.displayName }),
    );
  });
  return routes;
}

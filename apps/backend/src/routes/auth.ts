import { postIdSchema, postResponseSchema, updatePostInputSchema } from "@logeek/shared";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { AppError } from "../errors/app-error";
import {
  authenticateDiscordMember,
  codeChallenge,
  createLogAuthTokens,
  randomToken,
  readDiscordAuthConfig,
  redirectUri,
  verifyDiscordEditingMember,
  type LogIdentity,
} from "../services/discord-auth";
import {
  createDrizzlePostReadRepository,
  createPostReadService,
  type AuthorPostReadService,
} from "../services/post-read-service";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";
import { updateGalleryPost, type PostsWriteRouteDeps } from "./posts-write";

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

type OwnPostDeps = {
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  read?: Pick<AuthorPostReadService, "getOwnedPostById">;
  write?: PostsWriteRouteDeps;
};
const hasLogSession = (c: Context<BackendAppEnv>) =>
  /(?:^|;)\s*(?:__Host-)?log-auth-session=/.test(c.req.header("Cookie") ?? "");
const postMissing = () =>
  new AppError({
    statusCode: 404,
    code: "NOT_FOUND",
    message: "編集できる作品が見つかりません。",
  });
const hideOtherPost = (error: unknown): never => {
  if (error instanceof AppError && (error.statusCode === 403 || error.statusCode === 404))
    throw postMissing();
  throw error;
};
const readOwnPostId = (id: string) => {
  const parsed = postIdSchema.safeParse(id.toLowerCase());
  if (!parsed.success) throw postMissing();
  return parsed.data;
};

export function createDiscordAuthRoutes(envReader: RuntimeEnvReader, ownPosts: OwnPostDeps = {}) {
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
      if (hasLogSession(c)) throw unavailable();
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

  const requirePostEditor = async (
    c: Context<BackendAppEnv>,
    writing: boolean,
  ): Promise<LogIdentity | Response> => {
    const config = getConfig(c);
    const notSignedIn = () =>
      c.json(
        {
          error: { code: "UNAUTHORIZED", message: "Discordでログインしてください。" },
        },
        401,
      );
    const authUnavailable = () =>
      c.json(
        {
          error: {
            code: "INTERNAL_SERVER_ERROR",
            message: "作品の編集権限を確認できませんでした。",
            details: { editOutcome: ["not-saved"] },
          },
        },
        503,
      );
    if (!config) return hasLogSession(c) ? authUnavailable() : notSignedIn();
    if (writing && c.req.header("Origin") !== config.LOG_WEB_ORIGIN)
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "LOGから操作してください。",
      });
    const jar = cookies(c, config.LOG_WEB_ORIGIN);
    try {
      const identity = await (await createLogAuthTokens(config)).readSession(jar.get("session"));
      if (!identity) return notSignedIn();
      if (await verifyDiscordEditingMember(config, identity.discordId)) return identity;
    } catch {
      return authUnavailable();
    }
    jar.set("session");
    return c.json(
      {
        error: {
          code: "FORBIDDEN",
          message: "指定のDiscordサーバーと現役生ロールを確認してください。",
          details: { reauthenticate: ["true"] },
        },
      },
      403,
    );
  };

  routes.get("/posts/:id", async (c) => {
    const id = readOwnPostId(c.req.param("id"));
    const editor = await requirePostEditor(c, false);
    if (editor instanceof Response) return editor;
    const runWithDb = ownPosts.resolveDbRunner?.(c.env) ?? runWithNodeDb;
    try {
      const post = ownPosts.read
        ? await ownPosts.read.getOwnedPostById(id, editor.discordId)
        : await runWithDb((db) =>
            createPostReadService(createDrizzlePostReadRepository(() => db)).getOwnedPostById(
              id,
              editor.discordId,
            ),
          );
      return c.json(postResponseSchema.parse(post), 200);
    } catch (error) {
      return hideOtherPost(error);
    }
  });

  routes.patch("/posts/:id", bodyLimit({ maxSize: 16_384 }), async (c) => {
    const id = readOwnPostId(c.req.param("id"));
    const editor = await requirePostEditor(c, true);
    if (editor instanceof Response) return editor;
    if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? ""))
      throw new AppError({ statusCode: 400, code: "BAD_REQUEST", message: "JSONが必要です。" });
    const body = await parseJsonBody(c);
    const edit =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const input = validateInput(updatePostInputSchema, {
      team: edit.team,
      title: edit.title,
      comment: edit.comment,
      url: edit.url,
      authorDiscordId: editor.discordId,
    });
    try {
      const post = await updateGalleryPost(c, ownPosts.write ?? {}, id, input);
      return c.json(postResponseSchema.parse(post), 200);
    } catch (error) {
      return hideOtherPost(error);
    }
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

import { challengerSchema, discordIdSchema, type Challenger, type Draw } from "@logeek/shared";
import { z } from "zod";
import { AppError } from "../errors/app-error";
import type { WebGachaBindings } from "../types/bindings";

const config = z.object({
  LOG_WEB_ORIGIN: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          value === url.origin &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
        );
      } catch {
        return false;
      }
    }),
  LOG_GACHA_SECRET: z.string().trim().min(32),
  DISCORD_CLIENT_ID: discordIdSchema,
  DISCORD_CLIENT_SECRET: z.string().trim().min(1),
  DISCORD_BOT_TOKEN: z.string().trim().min(1),
  DISCORD_GUILD_ID: discordIdSchema,
  DISCORD_ALLOWED_CHANNEL_ID: discordIdSchema,
  DISCORD_ALLOWED_ROLE_ID: discordIdSchema.optional(),
});
export type WebGachaConfig = z.infer<typeof config>;

const unavailable = () =>
  new AppError({
    statusCode: 503,
    code: "INTERNAL_SERVER_ERROR",
    message: "ガチャの準備ができていません。",
  });
const forbidden = () =>
  new AppError({
    statusCode: 403,
    code: "FORBIDDEN",
    message: "このサーバーでの挑戦権限を確認してください。",
  });

export function readWebGachaConfig(bindings?: WebGachaBindings): WebGachaConfig {
  const parsed = config.safeParse(bindings);
  if (!parsed.success) throw unavailable();
  return parsed.data;
}

const API = "https://discord.com/api/v10";
const memberSchema = z.object({
  roles: z.array(discordIdSchema),
  pending: z.boolean().optional(),
  nick: z.string().nullable().optional(),
  avatar: challengerSchema.shape.avatar.optional(),
  user: z.object({
    id: discordIdSchema,
    username: z.string().trim().min(1),
    global_name: z.string().nullable().optional(),
    avatar: challengerSchema.shape.avatar.optional(),
  }),
});

const requestDiscord = (path: string, init: RequestInit) =>
  fetch(API + path, { ...init, signal: AbortSignal.timeout(2500), redirect: "error" });

export const redirectUri = (cfg: WebGachaConfig) => cfg.LOG_WEB_ORIGIN + "/api/gacha/callback";

export async function exchangeDiscordCode(cfg: WebGachaConfig, code: string, verifier: string) {
  const exchange = await requestDiscord("/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: cfg.DISCORD_CLIENT_ID,
      client_secret: cfg.DISCORD_CLIENT_SECRET,
      redirect_uri: redirectUri(cfg),
      code,
      code_verifier: verifier,
    }),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  if (exchange.status === 400) return null;
  if (!exchange.ok) throw unavailable();
  const { access_token } = z
    .object({ access_token: z.string().min(1) })
    .parse(await exchange.json());
  const current = await requestDiscord("/oauth2/@me", {
    headers: { Authorization: "Bearer " + access_token },
  });
  if (!current.ok) throw unavailable();
  const { application, scopes, user } = z
    .object({
      application: z.object({ id: discordIdSchema }),
      scopes: z.array(z.string()),
      user: z.object({ id: discordIdSchema }),
    })
    .parse(await current.json());
  if (application.id !== cfg.DISCORD_CLIENT_ID || !scopes.includes("identify")) throw forbidden();
  // Neither Discord access nor refresh tokens leave this request.
  return user.id;
}

export async function getChallenger(cfg: WebGachaConfig, userId: string): Promise<Challenger> {
  try {
    const res = await requestDiscord("/guilds/" + cfg.DISCORD_GUILD_ID + "/members/" + userId, {
      headers: { Authorization: "Bot " + cfg.DISCORD_BOT_TOKEN },
    });
    if (res.status === 404) throw forbidden();
    if (!res.ok) throw unavailable();
    const m = memberSchema.parse(await res.json());
    if (
      m.user.id !== userId ||
      m.pending ||
      (cfg.DISCORD_ALLOWED_ROLE_ID && !m.roles.includes(cfg.DISCORD_ALLOWED_ROLE_ID))
    ) {
      throw forbidden();
    }
    return challengerSchema.parse({
      displayName: m.nick?.trim() || m.user.global_name?.trim() || m.user.username,
      avatar: m.avatar || m.user.avatar || null,
      ...(m.avatar ? { guildId: cfg.DISCORD_GUILD_ID } : {}),
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw unavailable();
  }
}

// Only after the first successful commit. A failed or ambiguous delivery must
// never roll the challenge back or turn a retried confirmation into a new post.
export async function announceStart(cfg: WebGachaConfig, draw: Draw, challenger: Challenger) {
  try {
    const headers = { Authorization: "Bot " + cfg.DISCORD_BOT_TOKEN };
    const path = "/channels/" + cfg.DISCORD_ALLOWED_CHANNEL_ID;
    const channel = await requestDiscord(path, { headers });
    if (!channel.ok) return "failed";
    const target = z
      .object({ id: discordIdSchema, guild_id: discordIdSchema })
      .parse(await channel.json());
    if (target.id !== cfg.DISCORD_ALLOWED_CHANNEL_ID || target.guild_id !== cfg.DISCORD_GUILD_ID)
      return "failed";
    // Block mentions and render untrusted names as inline code, not Markdown.
    const name = challenger.displayName.replace(/[`\r\n]/g, " ");
    const response = await requestDiscord(path + "/messages", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        content:
          "🎲 `" +
          name +
          "` さんが挑戦を開始しました！\n" +
          [draw.theme, draw.format, draw.rule].join(" × ") +
          "\n<" +
          cfg.LOG_WEB_ORIGIN +
          "/>",
        allowed_mentions: { parse: [] },
        nonce: draw.id.replaceAll("-", "").slice(0, 24),
        enforce_nonce: true,
      }),
    });
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}

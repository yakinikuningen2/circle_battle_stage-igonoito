import { challengerSchema, discordIdSchema, webGachaDraftSchema } from "@logeek/shared";
import { z } from "zod";
import type { DiscordAuthBindings } from "../types/bindings";

const configSchema = z.object({
  LOG_WEB_ORIGIN: z
    .string()
    .url()
    .refine((value) => {
      try {
        const url = new URL(value);
        return (
          value === url.origin &&
          (url.protocol === "https:" ||
            (url.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
        );
      } catch {
        return false;
      }
    }),
  LOG_AUTH_SESSION_SECRET: z.string().trim().min(32).max(256),
  DISCORD_CLIENT_ID: discordIdSchema,
  DISCORD_CLIENT_SECRET: z.string().trim().min(1),
  DISCORD_BOT_TOKEN: z.string().trim().min(1),
  DISCORD_GUILD_ID: discordIdSchema,
  DISCORD_ACTIVE_MEMBER_ROLE_ID: discordIdSchema,
});
type DiscordAuthConfig = z.infer<typeof configSchema>;

export function readDiscordAuthConfig(bindings?: DiscordAuthBindings) {
  const config = configSchema.safeParse(bindings);
  return config.success ? config.data : null;
}

const API = "https://discord.com/api/v10";
async function discordRequest(path: string, init: RequestInit) {
  // The configured workerd compatibility date does not support redirect:"error".
  const response = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(2500),
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Unexpected Discord redirect");
  }
  return response;
}

const identitySchema = z.object({
  application: z.object({ id: discordIdSchema }),
  scopes: z.array(z.string()),
  user: z.object({ id: discordIdSchema }),
});
const memberSchema = z.object({
  roles: z.array(discordIdSchema),
  pending: z.boolean().optional(),
  nick: z.string().nullable().optional(),
  avatar: challengerSchema.shape.avatar.catch(null).optional(),
  user: z.object({
    id: discordIdSchema,
    username: z.string().trim().min(1).max(100),
    global_name: z.string().nullable().optional(),
    avatar: challengerSchema.shape.avatar.catch(null).optional(),
  }),
});

function fetchDiscordGuildMember(config: DiscordAuthConfig, discordId: string) {
  return discordRequest("/guilds/" + config.DISCORD_GUILD_ID + "/members/" + discordId, {
    headers: { Authorization: "Bot " + config.DISCORD_BOT_TOKEN },
  });
}
function activeMember(
  config: DiscordAuthConfig,
  discordId: string,
  member: z.infer<typeof memberSchema>,
) {
  return (
    member.user.id === discordId &&
    !member.pending &&
    member.roles.includes(config.DISCORD_ACTIVE_MEMBER_ROLE_ID)
  );
}

export async function readDiscordActiveMember(config: DiscordAuthConfig, discordId: string) {
  const result = await fetchDiscordGuildMember(config, discordId);
  if (!result.ok) {
    if (result.status === 403 || result.status === 404) {
      // Unknown Member / User Is Banned. An unknown guild or Bot configuration error is not revocation.
      const body = z.object({ code: z.number() }).safeParse(await result.json().catch(() => null));
      if (body.success && (body.data.code === 10007 || body.data.code === 40007)) return null;
    }
    throw new Error("Discord membership unavailable");
  }
  const member = memberSchema.parse(await result.json());
  if (!activeMember(config, discordId, member)) return null;
  return challengerSchema.parse({
    displayName: (
      member.nick?.trim() ||
      member.user.global_name?.trim() ||
      member.user.username
    ).slice(0, 100),
    avatar: member.avatar || member.user.avatar || null,
    ...(member.avatar ? { guildId: config.DISCORD_GUILD_ID } : {}),
  });
}

export async function verifyDiscordEditingMember(config: DiscordAuthConfig, discordId: string) {
  return (await readDiscordActiveMember(config, discordId)) !== null;
}

export const redirectUri = (config: DiscordAuthConfig) =>
  config.LOG_WEB_ORIGIN + "/api/auth/callback";
export const logIdentitySchema = z
  .object({ discordId: discordIdSchema, displayName: z.string().trim().min(1).max(100) })
  .strict();
export type LogIdentity = z.infer<typeof logIdentitySchema>;
type DiscordLogin =
  { status: "authenticated"; identity: LogIdentity } | { status: "signin" | "forbidden" };

export async function authenticateDiscordMember(
  config: DiscordAuthConfig,
  code: string,
  verifier: string,
): Promise<DiscordLogin> {
  const exchange = await discordRequest("/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.DISCORD_CLIENT_ID,
      client_secret: config.DISCORD_CLIENT_SECRET,
      redirect_uri: redirectUri(config),
      code,
      code_verifier: verifier,
    }),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  if (exchange.status === 400) return { status: "signin" };
  if (!exchange.ok) throw new Error("Discord token exchange unavailable");
  const { access_token } = z
    .object({ access_token: z.string().min(1) })
    .parse(await exchange.json());
  const current = await discordRequest("/oauth2/@me", {
    headers: { Authorization: "Bearer " + access_token },
  });
  if (!current.ok) throw new Error("Discord identity unavailable");
  const { application, scopes, user } = identitySchema.parse(await current.json());
  if (application.id !== config.DISCORD_CLIENT_ID || !scopes.includes("identify"))
    return { status: "forbidden" };

  const result = await fetchDiscordGuildMember(config, user.id);
  if (result.status === 404) return { status: "forbidden" };
  if (!result.ok) throw new Error("Discord membership unavailable");
  const member = memberSchema.parse(await result.json());
  if (!activeMember(config, user.id, member)) return { status: "forbidden" };
  const displayName =
    member.nick?.trim() || member.user.global_name?.trim() || member.user.username;
  return {
    status: "authenticated",
    identity: logIdentitySchema.parse({
      discordId: user.id,
      displayName: displayName.slice(0, 100),
    }),
  };
}

const encoder = new TextEncoder();
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function codeChallenge(verifier: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
}

type TokenPurpose = "state" | "session" | "gacha-draft";

export async function createLogAuthTokens(config: DiscordAuthConfig) {
  const key = await crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", encoder.encode(config.LOG_AUTH_SESSION_SECRET)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const aad = (purpose: TokenPurpose) =>
    encoder.encode(
      JSON.stringify([
        "logeek-discord-auth-v1",
        purpose,
        config.LOG_WEB_ORIGIN,
        config.DISCORD_CLIENT_ID,
        config.DISCORD_GUILD_ID,
        config.DISCORD_ACTIVE_MEMBER_ROLE_ID,
      ]),
    );
  const read = async <T extends z.ZodTypeAny>(
    purpose: TokenPurpose,
    value: string | undefined,
    schema: T,
  ): Promise<z.infer<T> | null> => {
    if (!value || !/^[\w-]{40,4096}$/.test(value)) return null;
    try {
      const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
        c.charCodeAt(0),
      );
      if (base64url(bytes) !== value) return null;
      const raw = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: aad(purpose) },
        key,
        bytes.slice(12),
      );
      const decoded = z
        .object({ expiresAt: z.number().int(), payload: schema })
        .parse(JSON.parse(new TextDecoder().decode(raw)));
      return decoded.expiresAt > Date.now() ? decoded.payload : null;
    } catch {
      return null;
    }
  };
  return {
    async issue(purpose: TokenPurpose, payload: object, seconds: number) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad(purpose) },
        key,
        encoder.encode(JSON.stringify({ expiresAt: Date.now() + seconds * 1000, payload })),
      );
      return base64url(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
    },
    readState(value: string | undefined) {
      const secret = z.string().regex(/^[\w-]{43}$/);
      return read("state", value, z.object({ state: secret, verifier: secret }).strict());
    },
    readGachaDraft(value: string | undefined) {
      return read(
        "gacha-draft",
        value,
        z
          .object({
            sessionKey: z.string().regex(/^[\w-]{43}$/),
            draft: webGachaDraftSchema,
          })
          .strict(),
      );
    },
    // Server-side identity only. Privileged writes must also re-check current membership and role.
    readSession(value: string | undefined) {
      return read("session", value, logIdentitySchema);
    },
  };
}

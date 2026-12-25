export interface BotWorkerConfig {
  publicKey: string;
  clientId: string;
  guildId: string;
  channelId: string;
  roleId?: string;
  internalApiSecret: string;
  gachaActivityEnabled: boolean;
  gachaUrl?: string;
}

export interface BotWorkerRawBindings {
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_CLIENT_ID?: string;
  DISCORD_GUILD_ID?: string;
  DISCORD_ALLOWED_CHANNEL_ID?: string;
  DISCORD_ALLOWED_ROLE_ID?: string;
  INTERNAL_API_SECRET?: string;
  DISCORD_GACHA_ACTIVITY_ENABLED?: string;
  LOG_WEB_ORIGIN?: string;
}

const MAX_SNOWFLAKE = 18_446_744_073_709_551_615n;

// A bad/missing LOG setting must not break /register, /challenge or Discord PING.
function gachaUrl(value: string | undefined): string | undefined {
  const origin = value?.trim();
  if (!origin || !/^https:\/\/[^/?#@\s\\]+\/?$/i.test(origin)) return;
  try {
    return new URL("/?gacha=1", origin).href;
  } catch {
    return;
  }
}

const parseSnowflake = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  if (!trimmed || !/^[1-9][0-9]{0,19}$/.test(trimmed)) {
    return null;
  }
  return BigInt(trimmed) <= MAX_SNOWFLAKE ? trimmed : null;
};

const parsePublicKey = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  if (!trimmed || !/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return null;
  }
  return trimmed.toLowerCase();
};

export const readBotWorkerConfig = (
  env: BotWorkerRawBindings,
): { ok: true; config: BotWorkerConfig } | { ok: false; missingOrInvalid: string[] } => {
  const missingOrInvalid: string[] = [];

  const publicKey = parsePublicKey(env.DISCORD_PUBLIC_KEY);
  if (!publicKey) missingOrInvalid.push("DISCORD_PUBLIC_KEY");

  const clientId = parseSnowflake(env.DISCORD_CLIENT_ID);
  if (!clientId) missingOrInvalid.push("DISCORD_CLIENT_ID");

  const guildId = parseSnowflake(env.DISCORD_GUILD_ID);
  if (!guildId) missingOrInvalid.push("DISCORD_GUILD_ID");

  const channelId = parseSnowflake(env.DISCORD_ALLOWED_CHANNEL_ID);
  if (!channelId) missingOrInvalid.push("DISCORD_ALLOWED_CHANNEL_ID");

  const rawRoleId = env.DISCORD_ALLOWED_ROLE_ID?.trim();
  let roleId: string | undefined;
  if (rawRoleId) {
    const parsedRole = parseSnowflake(rawRoleId);
    if (!parsedRole) {
      missingOrInvalid.push("DISCORD_ALLOWED_ROLE_ID");
    } else {
      roleId = parsedRole;
    }
  }

  const internalApiSecret = env.INTERNAL_API_SECRET?.trim();
  if (!internalApiSecret) missingOrInvalid.push("INTERNAL_API_SECRET");

  if (
    missingOrInvalid.length > 0 ||
    !publicKey ||
    !clientId ||
    !guildId ||
    !channelId ||
    !internalApiSecret
  ) {
    return { ok: false, missingOrInvalid };
  }

  return {
    ok: true,
    config: {
      publicKey,
      clientId,
      guildId,
      channelId,
      roleId,
      internalApiSecret,
      gachaActivityEnabled: env.DISCORD_GACHA_ACTIVITY_ENABLED === "true",
      gachaUrl: gachaUrl(env.LOG_WEB_ORIGIN),
    },
  };
};

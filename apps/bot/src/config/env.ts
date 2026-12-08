import { httpUrlSchema } from "@logeek/shared";

export class BotConfigError extends Error {}

export interface BotConfig {
  token: string;
  clientId: string;
  guildId: string;
  channelId: string;
  roleId?: string;
  backendApiUrl: string;
  internalApiSecret: string;
}

const MAX_SNOWFLAKE = 18_446_744_073_709_551_615n;

const readSnowflake = (name: string, value: string | undefined): string => {
  if (!value || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > MAX_SNOWFLAKE) {
    throw new BotConfigError(`${name} に有効な Discord ID を設定してください。`);
  }
  return value;
};

const readBackendApiUrl = (value: string | undefined): string => {
  const parsed = httpUrlSchema.safeParse(value);
  if (!parsed.success) {
    throw new BotConfigError("BACKEND_API_URL に有効な HTTP(S) URL を設定してください。");
  }
  const url = new URL(parsed.data);
  if (url.search !== "" || url.hash !== "") {
    throw new BotConfigError("BACKEND_API_URL にクエリパラメータやフラグメントは指定できません。");
  }
  return parsed.data.replace(/\/+$/, "");
};

export const readBotConfig = (env: NodeJS.ProcessEnv = process.env): BotConfig => {
  const token = env.DISCORD_TOKEN?.trim();
  if (!token) {
    throw new BotConfigError("DISCORD_TOKEN を設定してください。");
  }

  const clientId = readSnowflake("DISCORD_CLIENT_ID", env.DISCORD_CLIENT_ID?.trim());
  const guildId = readSnowflake("DISCORD_GUILD_ID", env.DISCORD_GUILD_ID?.trim());
  const channelId = readSnowflake(
    "DISCORD_ALLOWED_CHANNEL_ID",
    env.DISCORD_ALLOWED_CHANNEL_ID?.trim(),
  );
  const configuredRoleId = env.DISCORD_ALLOWED_ROLE_ID?.trim();
  const roleId = configuredRoleId
    ? readSnowflake("DISCORD_ALLOWED_ROLE_ID", configuredRoleId)
    : undefined;

  const backendApiUrl = readBackendApiUrl(env.BACKEND_API_URL?.trim());
  const internalApiSecret = env.INTERNAL_API_SECRET?.trim();
  if (!internalApiSecret) {
    throw new BotConfigError("INTERNAL_API_SECRET を設定してください。");
  }

  return {
    token,
    clientId,
    guildId,
    channelId,
    roleId,
    backendApiUrl,
    internalApiSecret,
  };
};

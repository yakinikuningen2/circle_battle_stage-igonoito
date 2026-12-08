export class BotConfigError extends Error {}

const MAX_SNOWFLAKE = 18_446_744_073_709_551_615n;

const readSnowflake = (name: string, value: string | undefined): string => {
  if (!value || !/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > MAX_SNOWFLAKE) {
    throw new BotConfigError(`${name} に有効な Discord ID を設定してください。`);
  }
  return value;
};

export const readBotConfig = (env: NodeJS.ProcessEnv = process.env) => {
  const token = env.DISCORD_TOKEN?.trim();
  if (!token) {
    throw new BotConfigError("DISCORD_TOKEN を設定してください。");
  }

  const guildId = readSnowflake("DISCORD_GUILD_ID", env.DISCORD_GUILD_ID?.trim());
  const channelId = readSnowflake(
    "DISCORD_ALLOWED_CHANNEL_ID",
    env.DISCORD_ALLOWED_CHANNEL_ID?.trim(),
  );
  const configuredRoleId = env.DISCORD_ALLOWED_ROLE_ID?.trim();
  const roleId = configuredRoleId
    ? readSnowflake("DISCORD_ALLOWED_ROLE_ID", configuredRoleId)
    : undefined;

  return { token, guildId, channelId, roleId };
};

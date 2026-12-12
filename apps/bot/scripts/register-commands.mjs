import { pathToFileURL } from "node:url";

const REGISTER_COMMAND = {
  name: "register",
  description: "作品をギャラリーに登録します",
  type: 1,
};

const requireSnowflake = (value, key) => {
  if (!value || !/^[1-9][0-9]{0,19}$/.test(value)) {
    throw new Error(`${key} must be a valid Discord ID`);
  }
  return value;
};

export const registerCommand = async (env = process.env, fetchFn = globalThis.fetch) => {
  if (!env.DISCORD_TOKEN) throw new Error("DISCORD_TOKEN is required");
  const clientId = requireSnowflake(env.DISCORD_CLIENT_ID, "DISCORD_CLIENT_ID");
  const guildId = requireSnowflake(env.DISCORD_GUILD_ID, "DISCORD_GUILD_ID");
  const endpoint = `https://discord.com/api/v10/applications/${clientId}/guilds/${guildId}/commands`;
  const headers = { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" };
  const response = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(REGISTER_COMMAND),
  });
  if (!response.ok)
    throw new Error(`Discord command registration failed (HTTP ${response.status})`);
  const command = await response.json();
  if (
    command.name !== REGISTER_COMMAND.name ||
    command.type !== REGISTER_COMMAND.type ||
    !command.id
  ) {
    throw new Error("Unexpected Discord command response");
  }
  return { id: command.id, name: command.name, type: command.type };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  registerCommand()
    .then((command) => console.log(JSON.stringify({ ok: true, command })))
    .catch(() => {
      console.error("Command registration failed. Check configuration and Discord access.");
      process.exitCode = 1;
    });
}

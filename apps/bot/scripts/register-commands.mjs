import { pathToFileURL } from "node:url";

export const GATEWAY_REGISTER_COMMAND = {
  name: "register",
  description: "作品をギャラリーに登録します",
  type: 1,
};

export const REGISTER_COMMAND = {
  ...GATEWAY_REGISTER_COMMAND,
  options: [
    {
      name: "challenge",
      description: "挑戦中のお題に紐付け、作品登録と同時に挑戦を完了する",
      type: 5,
      required: false,
    },
  ],
};

export const EDIT_COMMAND = {
  name: "edit",
  description: "登録済みの自分の作品を編集・削除します",
  type: 1,
};

export const PROFILE_COMMAND = {
  name: "profile",
  description: "LoGeek の作者プロフィールを登録・編集します",
  type: 1,
};

export const GACHA_COMMAND = { name: "gacha", description: "LOGのお題ガチャを開きます", type: 1 };
export const CHALLENGE_COMMAND = {
  name: "challenge",
  description: "現在の挑戦を確認・リタイアします",
  type: 1,
};
export const GACHA_ACTIVITY_COMMAND = {
  name: "gacha-activity",
  description: "お題ガチャを Discord Activity で開きます",
  type: 1,
};
export const GUILD_COMMANDS = [
  REGISTER_COMMAND,
  EDIT_COMMAND,
  PROFILE_COMMAND,
  GACHA_COMMAND,
  CHALLENGE_COMMAND,
];

const requireSnowflake = (value, key) => {
  if (!value || !/^[1-9][0-9]{0,19}$/.test(value)) {
    throw new Error(`${key} must be a valid Discord ID`);
  }
  return value;
};

export const registerCommand = async (
  env = process.env,
  fetchFn = globalThis.fetch,
  commandDef = REGISTER_COMMAND,
) => {
  if (!env.DISCORD_TOKEN) throw new Error("DISCORD_TOKEN is required");
  const clientId = requireSnowflake(env.DISCORD_CLIENT_ID, "DISCORD_CLIENT_ID");
  const guildId = requireSnowflake(env.DISCORD_GUILD_ID, "DISCORD_GUILD_ID");
  const endpoint = `https://discord.com/api/v10/applications/${clientId}/guilds/${guildId}/commands`;
  const headers = { Authorization: `Bot ${env.DISCORD_TOKEN}`, "Content-Type": "application/json" };
  const response = await fetchFn(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(commandDef),
  });
  if (!response.ok)
    throw new Error(`Discord command registration failed (HTTP ${response.status})`);
  const command = await response.json();
  if (command.name !== commandDef.name || command.type !== commandDef.type || !command.id) {
    throw new Error("Unexpected Discord command response");
  }
  return { id: command.id, name: command.name, type: command.type };
};

export const registerCommands = async (
  env = process.env,
  fetchFn = globalThis.fetch,
  mode = "worker",
) => {
  if (mode === "activity") {
    if (env.DISCORD_GACHA_ACTIVITY_ENABLED !== "true") {
      throw new Error("DISCORD_GACHA_ACTIVITY_ENABLED must be true for --activity");
    }
    return [await registerCommand(env, fetchFn, GACHA_ACTIVITY_COMMAND)];
  }
  if (mode !== "gateway" && mode !== "worker")
    throw new Error("Use --worker, --gateway or --activity");
  const commands = mode === "gateway" ? [GATEWAY_REGISTER_COMMAND] : GUILD_COMMANDS;
  const registered = [];
  // 他コマンドを一括置換しないため PUT ではなくコマンド単位の POST で個別 upsert する
  for (const commandDef of commands) {
    registered.push(await registerCommand(env, fetchFn, commandDef));
  }
  return registered;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const mode =
    args.length === 0 || args[0] === "--worker"
      ? "worker"
      : args[0] === "--gateway"
        ? "gateway"
        : args[0] === "--activity"
          ? "activity"
          : "";
  registerCommands(process.env, globalThis.fetch, args.length <= 1 ? mode : "")
    .then((commands) => console.log(JSON.stringify({ ok: true, commands })))
    .catch(() => {
      console.error("Command registration failed. Check configuration and Discord access.");
      process.exitCode = 1;
    });
}

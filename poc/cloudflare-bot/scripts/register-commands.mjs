import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pocBotDir = path.resolve(__dirname, "..");
const devVarsPath = path.join(pocBotDir, ".dev.vars");

const REGISTER_COMMANDS_PAYLOAD = [
  {
    name: "register",
    description: "作品をギャラリーに登録します",
    type: 1,
  },
];

const readLocalDevVarsOnly = () => {
  // 本番 .env や環境変数への誤接続を防ぐため、poc/cloudflare-bot/.dev.vars のみを参照する
  if (!fs.existsSync(devVarsPath)) {
    throw new Error("poc/cloudflare-bot/.dev.vars が存在しません");
  }
  const raw = fs.readFileSync(devVarsPath, "utf8");
  const map = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx === -1) continue;
    map.set(trimmed.slice(0, idx).trim(), trimmed.slice(idx + 1).trim());
  }
  return map;
};

const requireSnowflake = (vars, key) => {
  const value = vars.get(key);
  if (!value || !/^[1-9][0-9]{0,19}$/.test(value)) {
    throw new Error(`${key} に有効な Discord ID を設定してください`);
  }
  return value;
};

const main = async () => {
  const vars = readLocalDevVarsOnly();
  const token = vars.get("DISCORD_TOKEN");
  if (!token) {
    throw new Error("DISCORD_TOKEN が poc/cloudflare-bot/.dev.vars に設定されていません");
  }
  const clientId = requireSnowflake(vars, "DISCORD_CLIENT_ID");
  const guildId = requireSnowflake(vars, "DISCORD_GUILD_ID");

  const endpoint = `https://discord.com/api/v10/applications/${encodeURIComponent(clientId)}/guilds/${encodeURIComponent(guildId)}/commands`;
  const res = await fetch(endpoint, {
    method: "PUT",
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(REGISTER_COMMANDS_PAYLOAD),
  });

  const text = await res.text();
  if (!res.ok) {
    // トークンや生エラー詳細は出力せず HTTP ステータスのみ報告する
    throw new Error(`Discord コマンド登録に失敗しました (HTTP ${res.status})`);
  }

  let registered = [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      registered = parsed.map((cmd) => ({
        id: cmd.id,
        name: cmd.name,
        description: cmd.description,
      }));
    }
  } catch {
    registered = [];
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        status: res.status,
        guildId,
        registeredCommands: registered,
      },
      null,
      2,
    ),
  );
};

main().catch((err) => {
  console.error(
    "Command registration failed:",
    err instanceof Error ? err.message : "UnknownError",
  );
  process.exit(1);
});

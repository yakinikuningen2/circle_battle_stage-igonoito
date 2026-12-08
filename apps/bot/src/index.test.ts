import * as Discord from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({ login: vi.fn(), on: vi.fn(), once: vi.fn() }));

vi.mock("discord.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Discord>()),
  Client: class {
    login = client.login;
    on = client.on;
    once = client.once;
  },
}));

const originalExitCode = process.exitCode;
const testToken = "test-token-for-logging-check";

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("DISCORD_TOKEN", testToken);
  vi.stubEnv("DISCORD_GUILD_ID", "111");
  vi.stubEnv("DISCORD_ALLOWED_CHANNEL_ID", "222");
  vi.stubEnv("DISCORD_ALLOWED_ROLE_ID", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

describe("Discord Bot の起動と応答", () => {
  it("必須設定がなければ接続を開始しない", async () => {
    vi.stubEnv("DISCORD_ALLOWED_CHANNEL_ID", undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await import("./index");

    expect(client.login).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "DISCORD_ALLOWED_CHANNEL_ID に有効な Discord ID を設定してください。",
    );
    expect(process.exitCode).toBe(1);
  });

  it("ログインに失敗した場合はトークンを含まないメッセージで終了する", async () => {
    client.login.mockRejectedValue(new Error(testToken));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    await import("./index");

    expect(client.login).toHaveBeenCalledExactlyOnceWith(testToken);
    expect(log).toHaveBeenCalledExactlyOnceWith("Discord Bot の起動に失敗しました。");
    expect(process.exitCode).toBe(1);
  });

  it.each(["command", "modal"])("不許可の %s に本人だけが見える拒否応答を返す", async (kind) => {
    await import("./index");
    const handler = client.on.mock.calls.find(
      ([event]) => event === Discord.Events.InteractionCreate,
    )?.[1];
    expect(handler).toBeTypeOf("function");
    const reply = vi.fn();

    await handler({
      isCommand: () => kind === "command",
      isModalSubmit: () => kind === "modal",
      guildId: "111",
      channelId: "333",
      member: null,
      reply,
    });

    expect(reply).toHaveBeenCalledExactlyOnceWith({
      content: "この操作を実行する権限がありません。",
      flags: Discord.MessageFlags.Ephemeral,
    });
  });
});

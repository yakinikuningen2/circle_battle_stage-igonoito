import * as Discord from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REGISTER_COMMAND_NAME,
  REGISTER_FIELD_IDS,
  REGISTER_MODAL_CUSTOM_ID,
} from "./commands/register";

const client = vi.hoisted(() => ({ login: vi.fn(), on: vi.fn(), once: vi.fn() }));
const restPut = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const restSetToken = vi.hoisted(() => vi.fn());

vi.mock("discord.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Discord>()),
  Client: class {
    login = client.login;
    on = client.on;
    once = client.once;
  },
  REST: class {
    setToken(token: string) {
      restSetToken(token);
      return this;
    }
    put = restPut;
  },
}));

const originalExitCode = process.exitCode;
const testToken = "test-token-for-logging-check";

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  restPut.mockResolvedValue([]);
  vi.stubEnv("DISCORD_TOKEN", testToken);
  vi.stubEnv("DISCORD_CLIENT_ID", "100");
  vi.stubEnv("DISCORD_GUILD_ID", "111");
  vi.stubEnv("DISCORD_ALLOWED_CHANNEL_ID", "222");
  vi.stubEnv("DISCORD_ALLOWED_ROLE_ID", undefined);
  vi.stubEnv("BACKEND_API_URL", "http://localhost:8787");
  vi.stubEnv("INTERNAL_API_SECRET", "internal-secret-value");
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

  it("ClientReady 時にギルドコマンドを変更しない", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    await import("./index");

    const readyHandler = client.once.mock.calls.find(
      ([event]) => event === Discord.Events.ClientReady,
    )?.[1];
    expect(readyHandler).toBeTypeOf("function");

    readyHandler();
    expect(restPut).not.toHaveBeenCalled();
    expect(restSetToken).not.toHaveBeenCalled();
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
      isChatInputCommand: () => kind === "command",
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

  it("許可されたチャンネルの /register コマンドでモーダルを表示する", async () => {
    await import("./index");
    const handler = client.on.mock.calls.find(
      ([event]) => event === Discord.Events.InteractionCreate,
    )?.[1];
    expect(handler).toBeTypeOf("function");
    const showModal = vi.fn().mockResolvedValue(undefined);

    await handler({
      isCommand: () => true,
      isChatInputCommand: () => true,
      isModalSubmit: () => false,
      commandName: REGISTER_COMMAND_NAME,
      options: { getBoolean: () => null },
      guildId: "111",
      channelId: "222",
      member: null,
      showModal,
    });

    expect(showModal).toHaveBeenCalledTimes(1);
    expect(showModal.mock.calls[0]?.[0].toJSON().custom_id).toBe(REGISTER_MODAL_CUSTOM_ID);
  });

  it.each([REGISTER_COMMAND_NAME, "gacha", "challenge"])(
    "未対応の挑戦操作 %s を通常登録へ進めず本人に案内する",
    async (commandName) => {
      await import("./index");
      const handler = client.on.mock.calls.find(
        ([event]) => event === Discord.Events.InteractionCreate,
      )?.[1];
      const showModal = vi.fn();
      const reply = vi.fn();
      await handler({
        isCommand: () => true,
        isChatInputCommand: () => true,
        isModalSubmit: () => false,
        commandName,
        options: { getBoolean: () => true },
        guildId: "111",
        channelId: "222",
        member: null,
        reply,
        showModal,
      });
      expect(reply).toHaveBeenCalledExactlyOnceWith({
        content: expect.stringContaining("挑戦機能は現在利用できません"),
        flags: Discord.MessageFlags.Ephemeral,
      });
      expect(showModal).not.toHaveBeenCalled();
    },
  );

  it("許可されたチャンネルのモーダル送信で登録 API を呼び出し完了メッセージを返す", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "11111111-1111-4111-8111-111111111111",
          title: "ルーティングテスト作品",
          url: "https://example.com/routed",
          comment: "テスト",
          status: "wip",
          tags: ["TypeScript"],
          ogpImageUrl: null,
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    );

    await import("./index");
    const handler = client.on.mock.calls.find(
      ([event]) => event === Discord.Events.InteractionCreate,
    )?.[1];
    expect(handler).toBeTypeOf("function");

    const fields: Record<string, string> = {
      [REGISTER_FIELD_IDS.title]: "ルーティングテスト作品",
      [REGISTER_FIELD_IDS.url]: "https://example.com/routed",
      [REGISTER_FIELD_IDS.comment]: "テスト",
      [REGISTER_FIELD_IDS.tags]: "TypeScript",
    };
    const selectFields: Record<string, string[]> = {
      [REGISTER_FIELD_IDS.status]: ["wip"],
    };
    const deferReply = vi.fn().mockResolvedValue(undefined);
    const editReply = vi.fn().mockResolvedValue(undefined);
    const deleteReply = vi.fn().mockResolvedValue(undefined);
    const followUp = vi.fn().mockResolvedValue(undefined);

    await handler({
      isCommand: () => false,
      isChatInputCommand: () => false,
      isModalSubmit: () => true,
      customId: REGISTER_MODAL_CUSTOM_ID,
      guildId: "111",
      channelId: "222",
      member: null,
      user: { id: "999888777" },
      fields: {
        getTextInputValue: (id: string) => fields[id] ?? "",
        getStringSelectValues: (id: string) => selectFields[id] ?? [],
      },
      reply: vi.fn(),
      deferReply,
      editReply,
      deleteReply,
      followUp,
    });

    expect(deferReply).toHaveBeenCalledWith({ flags: Discord.MessageFlags.Ephemeral });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchSpy.mock.calls[0]!;
    expect(calledUrl).toBe("http://localhost:8787/api/posts");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      "X-Internal-Secret": "internal-secret-value",
    });
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(deleteReply).not.toHaveBeenCalled();
    expect(editReply).toHaveBeenCalledWith({ content: "作品を登録しました。" });
    expect(followUp).toHaveBeenCalledTimes(1);
    expect(followUp).toHaveBeenCalledWith({
      content: expect.any(String),
      allowedMentions: { parse: [] },
    });
    const replyArg = followUp.mock.calls[0]?.[0] as { content: string };
    expect(replyArg.content).toContain("作品を登録しました！");
    expect(replyArg.content).toContain("ルーティングテスト作品");
  });
});

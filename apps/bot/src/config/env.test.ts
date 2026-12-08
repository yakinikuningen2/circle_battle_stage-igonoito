import { describe, expect, it } from "vitest";
import { readBotConfig } from "./env";

const validEnv = {
  DISCORD_TOKEN: "test-token",
  DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_ALLOWED_CHANNEL_ID: "234567890123456789",
};

describe("readBotConfig", () => {
  it("各設定値の前後の空白を除き、任意のロールを読み込む", () => {
    expect(
      readBotConfig({
        DISCORD_TOKEN: " test-token ",
        DISCORD_GUILD_ID: " 123456789012345678 ",
        DISCORD_ALLOWED_CHANNEL_ID: " 234567890123456789 ",
        DISCORD_ALLOWED_ROLE_ID: " 345678901234567890 ",
      }),
    ).toEqual({
      token: "test-token",
      guildId: "123456789012345678",
      channelId: "234567890123456789",
      roleId: "345678901234567890",
    });
    expect(readBotConfig({ ...validEnv, DISCORD_ALLOWED_ROLE_ID: " " }).roleId).toBeUndefined();
  });

  it.each(["DISCORD_TOKEN", "DISCORD_GUILD_ID", "DISCORD_ALLOWED_CHANNEL_ID"])(
    "必須の %s が欠けている場合は設定エラーにする",
    (name) => {
      expect(() => readBotConfig({ ...validEnv, [name]: undefined })).toThrow(name);
    },
  );

  it.each(["invalid-id", "0", "18446744073709551616"])(
    "不正なロールID %s は値を含めずに報告する",
    (value) => {
      expect(() => readBotConfig({ ...validEnv, DISCORD_ALLOWED_ROLE_ID: value })).toThrow(
        /^DISCORD_ALLOWED_ROLE_ID に有効な Discord ID を設定してください。$/,
      );
    },
  );
});

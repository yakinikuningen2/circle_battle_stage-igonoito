import { describe, expect, it } from "vitest";
import { readBotConfig } from "./env";

const validEnv = {
  DISCORD_TOKEN: "test-token",
  DISCORD_CLIENT_ID: "111222333444555666",
  DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_ALLOWED_CHANNEL_ID: "234567890123456789",
  BACKEND_API_URL: "http://localhost:8787",
  INTERNAL_API_SECRET: "test-internal-secret",
};

describe("readBotConfig", () => {
  it("各設定値の前後の空白を除き、任意のロールと末尾スラッシュを正規化して読み込む", () => {
    expect(
      readBotConfig({
        DISCORD_TOKEN: " test-token ",
        DISCORD_CLIENT_ID: " 111222333444555666 ",
        DISCORD_GUILD_ID: " 123456789012345678 ",
        DISCORD_ALLOWED_CHANNEL_ID: " 234567890123456789 ",
        DISCORD_ALLOWED_ROLE_ID: " 345678901234567890 ",
        BACKEND_API_URL: " https://api.example.com/ ",
        INTERNAL_API_SECRET: " secret-value ",
      }),
    ).toEqual({
      token: "test-token",
      clientId: "111222333444555666",
      guildId: "123456789012345678",
      channelId: "234567890123456789",
      roleId: "345678901234567890",
      backendApiUrl: "https://api.example.com",
      internalApiSecret: "secret-value",
    });
    expect(readBotConfig({ ...validEnv, DISCORD_ALLOWED_ROLE_ID: " " }).roleId).toBeUndefined();
  });

  it.each([
    "DISCORD_TOKEN",
    "DISCORD_CLIENT_ID",
    "DISCORD_GUILD_ID",
    "DISCORD_ALLOWED_CHANNEL_ID",
    "BACKEND_API_URL",
    "INTERNAL_API_SECRET",
  ])("必須の %s が欠けている場合は設定エラーにする", (name) => {
    expect(() => readBotConfig({ ...validEnv, [name]: undefined })).toThrow(name);
  });

  it.each(["invalid-id", "0", "18446744073709551616"])(
    "不正なロールID %s は値を含めずに報告する",
    (value) => {
      expect(() => readBotConfig({ ...validEnv, DISCORD_ALLOWED_ROLE_ID: value })).toThrow(
        /^DISCORD_ALLOWED_ROLE_ID に有効な Discord ID を設定してください。$/,
      );
    },
  );

  it.each(["ftp://example.com", "javascript:alert(1)", "not-a-url"])(
    "不正な BACKEND_API_URL (%s) は値を含めずに報告する",
    (value) => {
      expect(() => readBotConfig({ ...validEnv, BACKEND_API_URL: value })).toThrow(
        /^BACKEND_API_URL に有効な HTTP\(S\) URL を設定してください。$/,
      );
    },
  );

  it.each([
    "https://api.example.com?foo=bar",
    "https://api.example.com#section",
    "https://api.example.com/v1/?token=secret#top",
  ])("クエリやフラグメントを含む BACKEND_API_URL (%s) はエラーにする", (value) => {
    expect(() => readBotConfig({ ...validEnv, BACKEND_API_URL: value })).toThrow(
      /^BACKEND_API_URL にクエリパラメータやフラグメントは指定できません。$/,
    );
  });
});

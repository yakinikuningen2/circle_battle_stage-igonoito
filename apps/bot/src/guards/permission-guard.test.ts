import { describe, expect, it } from "vitest";
import { hasInteractionPermission } from "./permission-guard";

const config = { guildId: "111", channelId: "222" };
const allowedSource = { ...config, member: null };

describe("hasInteractionPermission", () => {
  it("許可されたサーバーとチャンネルの組み合わせを通す", () => {
    expect(hasInteractionPermission(allowedSource, config)).toBe(true);
  });

  it.each([
    { guildId: "333", channelId: "222" },
    { guildId: "111", channelId: "333" },
    { guildId: null, channelId: "222" },
    { guildId: "111", channelId: null },
  ])("許可条件を満たさない実行元 %j を拒否する", (source) => {
    expect(hasInteractionPermission({ ...source, member: null }, config)).toBe(false);
  });

  const withRole = { ...config, roleId: "444" };

  it.each([{ roles: ["444"] }, { roles: { cache: new Set(["444"]) } }])(
    "Discordのメンバー情報の形式にかかわらず、指定ロールがあれば通す",
    (member) => {
      expect(hasInteractionPermission({ ...allowedSource, member }, withRole)).toBe(true);
    },
  );

  it.each([null, { roles: ["555"] }, { roles: { cache: new Set(["555"]) } }])(
    "指定ロールを確認できないメンバー %j を拒否する",
    (member) => {
      expect(hasInteractionPermission({ ...allowedSource, member }, withRole)).toBe(false);
    },
  );
});

import type { AuthorProfileResponse } from "@logeek/shared";
import { describe, expect, it } from "vitest";
import {
  buildProfileModalData,
  parseProfileModalInput,
  resolveDiscordDisplayName,
} from "./profile";

const registeredProfile: AuthorProfileResponse = {
  id: "550e8400-e29b-41d4-a716-446655440071",
  displayName: "DB登録済み表示名",
  githubUsername: "octocat",
  githubUrl: "https://github.com/octocat",
  xUsername: "logeek_dev",
  xUrl: "https://x.com/logeek_dev",
  postCount: 3,
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
};

describe("profile command helpers (#71)", () => {
  it("Discord 表示名を nick → global_name → username の優先順位で解決する", () => {
    expect(
      resolveDiscordDisplayName({
        member: {
          nick: " サーバーニックネーム ",
          user: { global_name: "グローバル名", username: "raw_user" },
        },
      }),
    ).toBe("サーバーニックネーム");

    expect(
      resolveDiscordDisplayName({
        member: {
          nick: "   ",
          user: { global_name: "グローバル名", username: "raw_user" },
        },
      }),
    ).toBe("グローバル名");

    expect(
      resolveDiscordDisplayName({
        member: {
          nick: null,
          user: { global_name: null, username: "raw_user" },
        },
      }),
    ).toBe("raw_user");

    expect(
      resolveDiscordDisplayName({
        user: { global_name: "DMグローバル名", username: "dm_user" },
      }),
    ).toBe("DMグローバル名");

    expect(
      resolveDiscordDisplayName({
        member: { nick: "あ".repeat(60) },
      }),
    ).toHaveLength(50);

    // 49文字 + サロゲートペア絵文字(2コード単位) の場合、絵文字を途中で割らず 49 文字で止める
    const emojiBoundary = resolveDiscordDisplayName({
      member: { nick: `${"あ".repeat(49)}🚀太郎` },
    });
    expect(emojiBoundary).toBe("あ".repeat(49));
    expect(/[\uD800-\uDFFF]/.test(emojiBoundary ?? "")).toBe(false);

    expect(resolveDiscordDisplayName({})).toBeUndefined();
  });

  it("初回は Discord 自動取得の表示名を初期値にし、登録済み時は DB の表示名を優先する", () => {
    const initialModal = buildProfileModalData({
      fallbackDisplayName: "Discord自動取得名",
    });
    expect(initialModal.title).toBe("作者プロフィールを登録");
    expect(initialModal.components[0]?.description).toContain("Discord ID非公開");
    expect(initialModal.components[0]?.component).toMatchObject({ value: "Discord自動取得名" });

    const editModal = buildProfileModalData({
      existingProfile: registeredProfile,
      fallbackDisplayName: "Discord側の別名",
    });
    expect(editModal.title).toBe("作者プロフィールを編集");
    expect(editModal.components[0]?.component).toMatchObject({ value: "DB登録済み表示名" });
    expect(editModal.components[1]?.component).toMatchObject({ value: "octocat" });
    expect(editModal.components[2]?.component).toMatchObject({ value: "logeek_dev" });
  });

  it("表示名のみ・片方SNS・解除（空欄）を受理し、空表示名・不正SNS名を拒否する", () => {
    expect(
      parseProfileModalInput({
        displayName: "  LoGeek太郎  ",
        githubUsername: "",
        xUsername: "   ",
        discordUserId: "555",
      }),
    ).toEqual({
      success: true,
      data: {
        discordUserId: "555",
        displayName: "LoGeek太郎",
        githubUsername: null,
        xUsername: null,
      },
    });

    const badName = parseProfileModalInput({
      displayName: "   ",
      githubUsername: "octocat",
      xUsername: "",
      discordUserId: "555",
    });
    expect(badName.success).toBe(false);

    const badGithub = parseProfileModalInput({
      displayName: "LoGeek太郎",
      githubUsername: "@octocat",
      xUsername: "",
      discordUserId: "555",
    });
    expect(badGithub.success).toBe(false);

    const maxX = parseProfileModalInput({
      displayName: "LoGeek太郎",
      githubUsername: "",
      xUsername: "a".repeat(30),
      discordUserId: "555",
    });
    expect(maxX.success).toBe(true);

    const badX = parseProfileModalInput({
      displayName: "LoGeek太郎",
      githubUsername: "",
      xUsername: "https://x.com/logeek",
      discordUserId: "555",
    });
    expect(badX.success).toBe(false);

    const overMaxX = parseProfileModalInput({
      displayName: "LoGeek太郎",
      githubUsername: "",
      xUsername: "a".repeat(31),
      discordUserId: "555",
    });
    expect(overMaxX.success).toBe(false);
  });
});

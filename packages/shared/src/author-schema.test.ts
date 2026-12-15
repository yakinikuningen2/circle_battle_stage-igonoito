import { describe, expect, it } from "vitest";
import {
  authorProfileLookupResponseSchema,
  authorProfileResponseSchema,
  buildGitHubProfileUrl,
  buildXProfileUrl,
  githubUsernameSchema,
  upsertAuthorProfileInputSchema,
  xUsernameSchema,
} from "./author-schema";

describe("author-schema", () => {
  it("表示名のみ、片方のみ、両方ありのプロフィール入力を受理する", () => {
    expect(
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123456789012345678",
        displayName: "  LoGeek太郎  ",
      }),
    ).toEqual({
      discordUserId: "123456789012345678",
      displayName: "LoGeek太郎",
      githubUsername: null,
      xUsername: null,
    });

    expect(
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123456789012345678",
        displayName: "LoGeek太郎",
        githubUsername: "octo-cat-1",
        xUsername: null,
      }),
    ).toEqual({
      discordUserId: "123456789012345678",
      displayName: "LoGeek太郎",
      githubUsername: "octo-cat-1",
      xUsername: null,
    });

    expect(
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123456789012345678",
        displayName: "LoGeek太郎",
        githubUsername: "a",
        xUsername: "logeek_dev_01",
      }),
    ).toEqual({
      discordUserId: "123456789012345678",
      displayName: "LoGeek太郎",
      githubUsername: "a",
      xUsername: "logeek_dev_01",
    });
  });

  it("空の表示名や不正な GitHub / X ユーザー名を拒否する", () => {
    expect(() =>
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123",
        displayName: "   ",
      }),
    ).toThrow();

    expect(
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123",
        displayName: "あ".repeat(50),
      }).displayName,
    ).toHaveLength(50);

    expect(
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123",
        displayName: "🚀".repeat(25),
      }).displayName,
    ).toHaveLength(50);

    expect(() =>
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123",
        displayName: "あ".repeat(51),
      }),
    ).toThrow();

    expect(() =>
      upsertAuthorProfileInputSchema.parse({
        discordUserId: "123",
        displayName: "🚀".repeat(26),
      }),
    ).toThrow();

    // GitHub: 先頭・末尾ハイフン、連続ハイフン、URL、@付き、40文字超は拒否
    for (const invalid of [
      "",
      "-octocat",
      "octocat-",
      "octo--cat",
      "@octocat",
      "https://github.com/octocat",
      "octo_cat",
      "a".repeat(40),
    ]) {
      expect(githubUsernameSchema.safeParse(invalid).success, `github: ${invalid}`).toBe(false);
    }

    // X: 30文字以内は受理、@付き、ハイフン、URL、31文字超は拒否
    expect(xUsernameSchema.safeParse("a".repeat(30)).success).toBe(true);
    for (const invalid of ["", "@logeek", "lo-geek", "https://x.com/logeek", "a".repeat(31)]) {
      expect(xUsernameSchema.safeParse(invalid).success, `x: ${invalid}`).toBe(false);
    }
  });

  it("GitHub / X のプロフィール URL を固定オリジンから安全に組み立て、未設定時は null を返す", () => {
    expect(buildGitHubProfileUrl("octo-cat")).toBe("https://github.com/octo-cat");
    expect(buildGitHubProfileUrl(null)).toBeNull();
    expect(buildGitHubProfileUrl("https://evil.example/foo")).toBeNull();

    expect(buildXProfileUrl("logeek_dev")).toBe("https://x.com/logeek_dev");
    expect(buildXProfileUrl(null)).toBeNull();
    expect(buildXProfileUrl("@logeek_dev")).toBeNull();
  });

  it("authorProfileResponseSchema は discordUserId 等の非公開フィールドを除去する", () => {
    const parsed = authorProfileResponseSchema.parse({
      id: "550e8400-e29b-41d4-a716-446655440001",
      displayName: "LoGeek太郎",
      githubUsername: "octocat",
      githubUrl: "https://github.com/octocat",
      xUsername: null,
      xUrl: null,
      postCount: 2,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
      discordUserId: "secret-discord-id",
    });

    expect("discordUserId" in parsed).toBe(false);
    expect(
      authorProfileLookupResponseSchema.parse({
        registered: false,
        profile: null,
        postCount: 3,
      }),
    ).toEqual({
      registered: false,
      profile: null,
      postCount: 3,
    });
  });
});

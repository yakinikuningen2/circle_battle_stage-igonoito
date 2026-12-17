import crypto from "node:crypto";
import type { UpsertAuthorProfileInput } from "@logeek/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { createAuthorService, type AuthorRow } from "../services/author-service";
import type { AuthorGithubTagRefreshRequest } from "../services/author-github-tag-refresh";

const INTERNAL_SECRET = "test-internal-secret-71";
const USER_A = "111111111111111111";
const USER_B = "222222222222222222";

const createInMemoryAuthorTestApp = (
  initialPostsByUser: Record<string, number> = {},
  refreshGithubTags?: (request: AuthorGithubTagRefreshRequest) => Promise<void>,
) => {
  const store = new Map<string, AuthorRow>();
  const postCounts = new Map<string, number>(Object.entries(initialPostsByUser));

  const authorService = createAuthorService({
    findByDiscordUserId: async (discordUserId) => store.get(discordUserId) ?? null,
    countPostsByDiscordUserId: async (discordUserId) => postCounts.get(discordUserId) ?? 0,
    upsertByDiscordUserId: async (input: UpsertAuthorProfileInput) => {
      const now = new Date("2026-12-15T00:00:00.000Z");
      const existing = store.get(input.discordUserId);
      const next: AuthorRow = existing
        ? {
            ...existing,
            displayName: input.displayName,
            githubUsername: input.githubUsername,
            xUsername: input.xUsername,
            updatedAt: new Date("2026-12-15T01:00:00.000Z"),
          }
        : {
            id: crypto.randomUUID(),
            discordUserId: input.discordUserId,
            displayName: input.displayName,
            githubUsername: input.githubUsername,
            xUsername: input.xUsername,
            createdAt: now,
            updatedAt: now,
          };
      store.set(input.discordUserId, next);
      return next;
    },
  });

  return {
    app: createApp({
      authorsInternal: {
        authorService,
        internalApiSecret: INTERNAL_SECRET,
        refreshGithubTags,
      },
    }),
    store,
    postCounts,
  };
};

describe("認証付き内部 API (/api/internal/authors/me)", () => {
  it("認証トークンなし・不正トークンを 401 / 403 で拒否する", async () => {
    const { app } = createInMemoryAuthorTestApp();

    const noAuth = await app.request("/api/internal/authors/me", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ discordUserId: USER_A }),
    });
    expect(noAuth.status).toBe(401);

    const wrongAuth = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Internal-Secret": "wrong-secret",
      },
      body: JSON.stringify({ discordUserId: USER_A, displayName: "太郎" }),
    });
    expect(wrongAuth.status).toBe(403);
  });

  it("表示名のみ登録・SNS 追加/変更/解除・同一 Discord ID 再送で重複せず公開 ID が不変であることを確認する", async () => {
    const { app, store, postCounts } = createInMemoryAuthorTestApp({ [USER_A]: 2 });

    // 未登録状態でも過去の投稿件数が紐づけ対象として返る
    const before = await app.request("/api/internal/authors/me", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({ discordUserId: USER_A }),
    });
    expect(before.status).toBe(200);
    await expect(before.json()).resolves.toEqual({
      registered: false,
      profile: null,
      postCount: 2,
    });

    // 1) 表示名のみで登録（GitHub / X は未設定）
    const createdRes = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({
        discordUserId: USER_A,
        displayName: "LoGeek太郎",
        githubUsername: null,
        xUsername: null,
      }),
    });
    expect(createdRes.status).toBe(200);
    const createdText = await createdRes.text();
    expect(createdText).not.toContain(USER_A);
    expect(createdText).not.toContain("discordUserId");
    const created = JSON.parse(createdText) as {
      id: string;
      displayName: string;
      githubUsername: string | null;
      githubUrl: string | null;
      xUsername: string | null;
      xUrl: string | null;
      postCount: number;
    };
    expect(created).toMatchObject({
      displayName: "LoGeek太郎",
      githubUsername: null,
      githubUrl: null,
      xUsername: null,
      xUrl: null,
      postCount: 2,
    });

    // 登録後に新規作品が増えても同じ公開 ID に紐づく
    postCounts.set(USER_A, 3);

    // 2) GitHub / X を後から追加・表示名を変更しても公開 ID は同一で重複しない
    const updatedRes = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({
        discordUserId: USER_A,
        displayName: "LoGeek太郎(改)",
        githubUsername: "octo-cat",
        xUsername: "logeek_dev",
      }),
    });
    expect(updatedRes.status).toBe(200);
    const updated = (await updatedRes.json()) as typeof created;
    expect(updated.id).toBe(created.id);
    expect(updated.githubUrl).toBe("https://github.com/octo-cat");
    expect(updated.xUrl).toBe("https://x.com/logeek_dev");
    expect(updated.postCount).toBe(3);
    expect(store.size).toBe(1);

    // 3) 片方だけ解除（X を null）しても GitHub は維持される
    const clearedXRes = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({
        discordUserId: USER_A,
        displayName: "LoGeek太郎(改)",
        githubUsername: "octo-cat",
        xUsername: null,
      }),
    });
    expect(clearedXRes.status).toBe(200);
    const clearedX = (await clearedXRes.json()) as typeof created;
    expect(clearedX.id).toBe(created.id);
    expect(clearedX.githubUrl).toBe("https://github.com/octo-cat");
    expect(clearedX.xUsername).toBeNull();
    expect(clearedX.xUrl).toBeNull();
  });

  it("GitHub の追加・変更で本人の既存作品補完を応答後に行い、同じ名前や解除では行わない", async () => {
    let finishLookup!: () => void;
    const lookup = new Promise<void>((resolve) => {
      finishLookup = resolve;
    });
    const refresh = vi.fn((_request: AuthorGithubTagRefreshRequest) => lookup);
    const { app } = createInMemoryAuthorTestApp({ [USER_A]: 2 }, refresh);
    const waitUntil = vi.fn();

    const putProfile = (githubUsername: string | null, discordUserId = USER_A) =>
      app.request(
        "/api/internal/authors/me",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
          body: JSON.stringify({ discordUserId, displayName: "作者", githubUsername }),
        },
        {},
        { waitUntil, passThroughOnException() {}, props: {} },
      );

    try {
      expect((await putProfile(null)).status).toBe(200);
      const registered = await putProfile("alice");
      expect(registered.status).toBe(200);
      await expect(registered.json()).resolves.toMatchObject({
        githubUsername: "alice",
        postCount: 2,
      });
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ discordUserId: USER_A, username: "alice" });
      expect(waitUntil).toHaveBeenCalledOnce();

      expect((await putProfile("ALICE")).status).toBe(200);
      expect((await putProfile("another", USER_B)).status).toBe(200);
      expect(refresh).toHaveBeenCalledOnce();

      expect((await putProfile("alice-updated")).status).toBe(200);
      expect(refresh).toHaveBeenNthCalledWith(2, {
        discordUserId: USER_A,
        username: "alice-updated",
      });
      expect((await putProfile(null)).status).toBe(200);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      finishLookup();
      await Promise.all(waitUntil.mock.calls.map(([task]) => task));
    }
  });

  it("補完の内部エラーは保存済みプロフィールと応答を失敗させない", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const refresh = vi.fn().mockRejectedValue(new Error("test failure"));
      const { app } = createInMemoryAuthorTestApp({ [USER_A]: 1 }, refresh);
      const response = await app.request("/api/internal/authors/me", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
        body: JSON.stringify({
          discordUserId: USER_A,
          displayName: "作者",
          githubUsername: "alice",
        }),
      });
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ githubUsername: "alice" });
      await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
    } finally {
      log.mockRestore();
    }
  });

  it("同じ表示名の別 Discord ユーザーは別公開 ID として扱われ作品も混ざらない", async () => {
    const { app } = createInMemoryAuthorTestApp({ [USER_A]: 2, [USER_B]: 5 });

    const resA = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({ discordUserId: USER_A, displayName: "同名メンバー" }),
    });
    const resB = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({ discordUserId: USER_B, displayName: "同名メンバー" }),
    });

    const profA = (await resA.json()) as { id: string; postCount: number };
    const profB = (await resB.json()) as { id: string; postCount: number };
    expect(profA.id).not.toBe(profB.id);
    expect(profA.postCount).toBe(2);
    expect(profB.postCount).toBe(5);
  });

  it("空の表示名や不正な SNS ユーザー名は 400 で保存を拒否する", async () => {
    const { app, store } = createInMemoryAuthorTestApp();

    const blankName = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({ discordUserId: USER_A, displayName: "   " }),
    });
    expect(blankName.status).toBe(400);

    const badGithub = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({
        discordUserId: USER_A,
        displayName: "太郎",
        githubUsername: "https://github.com/octocat",
      }),
    });
    expect(badGithub.status).toBe(400);

    const badX = await app.request("/api/internal/authors/me", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Internal-Secret": INTERNAL_SECRET },
      body: JSON.stringify({
        discordUserId: USER_A,
        displayName: "太郎",
        xUsername: "@logeek",
      }),
    });
    expect(badX.status).toBe(400);
    expect(store.size).toBe(0);
  });
});

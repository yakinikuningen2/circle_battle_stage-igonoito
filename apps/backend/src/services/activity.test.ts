import { GACHA_CATALOG, createPostInputSchema, type GachaState } from "@logeek/shared";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { describe, expect, it, vi, afterEach } from "vitest";
import { createApp } from "../app";
import { transition } from "./gacha";
import { commitPostCreation } from "./post-write-service";

const empty: GachaState = { active: null, history: [], completedPostId: null };
const first = transition(
  empty,
  { type: "draw", level: "easy", previous: null, locked: [] },
  new Date(),
);
const id = first.history[0]!.id;
const now = new Date("2026-12-01T00:00:00Z");
const started = transition(first, { type: "start", id, minutes: 60 }, now);
const person = "123456789012345678";
const other = "223456789012345678";
const postId = crypto.randomUUID();

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("お題ガチャ", () => {
  it("登録作品の削除後も完了した履歴では再確定できない", () => {
    const removed = { ...first, history: [{ ...first.history[0]!, consumed: true as const }] };
    expect(() => transition(removed, { type: "start", id, minutes: null }, now)).toThrow();
    expect(
      transition(removed, { type: "roll", level: "easy" }, now).history[0]?.consumed,
    ).toBeUndefined();
  });
  it("固定した要素を維持し、直近10件を保存する", () => {
    let state = first;
    for (let i = 0; i < 12; i++) {
      const previousRule = state.history[0]!.rule;
      state = transition(
        state,
        {
          type: "draw",
          level: "chaos",
          previous: state.history[0]!.id,
          locked: ["theme", "format"],
        },
        now,
      );
      expect(state.history[0]!.rule).not.toBe(previousRule);
    }
    expect(state.history).toHaveLength(10);
    expect(state.history[0]).toMatchObject({
      theme: first.history[0]!.theme,
      format: first.history[0]!.format,
      level: "easy",
    });
    expect(() => transition(state, { type: "start", id, minutes: null }, now)).toThrow();
  });
  it("旧難易度ボタンも同じカタログから引き、固定中の現行条件はそのまま残す", () => {
    const random = vi.spyOn(Math, "random");
    for (const [i, rule] of GACHA_CATALOG.rule.entries()) {
      random.mockReturnValue((i + 0.5) / GACHA_CATALOG.rule.length);
      for (const level of ["easy", "chaos"] as const) {
        expect(transition(empty, { type: "roll", level }, now).history[0]).toMatchObject({
          level: "easy",
          rule,
        });
      }
    }
    const repeated = transition(
      first,
      { type: "draw", level: "chaos", previous: id, locked: ["rule"] },
      now,
    );
    expect(repeated.history[0]?.rule).toBe(first.history[0]?.rule);
  });
  it("過去のお題は履歴に保ち、新しい抽選では廃止済み項目を固定しない", () => {
    const old = {
      ...first.history[0]!,
      theme: "宇宙",
      format: "楽器",
      rule: "役に立たない",
      level: "chaos" as const,
    };
    const history = { ...empty, history: [old] };
    const redrawn = transition(
      history,
      { type: "draw", level: "chaos", previous: old.id, locked: ["format", "rule"] },
      now,
    );
    const newest = redrawn.history[0]!;
    expect(GACHA_CATALOG.theme).toContain(newest.theme);
    expect(GACHA_CATALOG.format).toContain(newest.format);
    expect(GACHA_CATALOG.rule).toContain(newest.rule);
    expect(redrawn.history[1]).toEqual(old);
    expect(
      transition(history, { type: "start", id: old.id, minutes: null }, now).active,
    ).toMatchObject({
      theme: old.theme,
      format: old.format,
      rule: old.rule,
      level: "chaos",
    });
  });
  it("時間切れでも二重挑戦と抽選を拒否し、本人はリタイアできる", () => {
    const later = new Date("2026-12-02T00:00:00Z");
    expect(started.active?.endsAt).toBe("2026-12-01T01:00:00.000Z");
    expect(() => transition(started, { type: "start", id, minutes: null }, later)).toThrow();
    expect(() =>
      transition(started, { type: "draw", level: "easy", locked: [], previous: id }, later),
    ).toThrow();
    expect(() => transition(started, { type: "retire", id: crypto.randomUUID() }, later)).toThrow();
    expect(
      transition(started, { type: "retire", id: started.active!.id }, later).active,
    ).toBeNull();
  });
});

describe("公開中の挑戦", () => {
  it("抽選は非公開、開始とリタイアだけ通知し公開一覧には個人IDと履歴を出さない", async () => {
    const { app, secret, queries, rows } = fixture();
    const broadcastPostEvent = vi.fn();
    const env = {
      POST_BROADCAST_HUB: { idFromName: () => 1, get: () => ({ broadcastPostEvent }) },
    };
    let seq = 800000000000000000n;
    const act = async (action: unknown, challenger?: unknown) => {
      const response = await app.request(
        "/api/internal/activity/gacha",
        {
          method: "POST",
          headers: { "X-Internal-Secret": secret },
          body: JSON.stringify({
            action,
            challenger,
            discordId: person,
            interactionId: String(++seq),
          }),
        },
        env,
      );
      expect(response.status).toBe(200);
      return (await response.json()) as GachaState;
    };
    rows.push([[person, [], null, 0, null, null]]);
    const draw = await act({ type: "roll", level: "easy" });
    expect(broadcastPostEvent).not.toHaveBeenCalled();
    rows.push([]);
    expect(await (await app.request("/api/activity/challenges")).json()).toEqual([]);
    rows.push([[person, draw.history, null, 0, null, null]]);
    const { active } = await act(
      { type: "start", id: draw.history[0]!.id, minutes: null },
      { displayName: "りん", guildId: other, avatar: "a".repeat(32) },
    );
    expect(broadcastPostEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "challenges.changed" }),
    );
    rows.push([[active]]);
    const list = await (await app.request("/api/activity/challenges")).json();
    expect(list).toEqual([
      { ...draw.history[0], id: active!.id, displayName: "りん", startedAt: active!.startedAt },
    ]);
    expect(queries.some((q) => q.includes('insert into "posts"'))).toBe(false);
    rows.push([[person, draw.history, active, 1, null, null]]);
    await act({ type: "retire", id: active!.id });
    expect(broadcastPostEvent).toHaveBeenCalledTimes(2);
  });
});

// Exercise the real Drizzle statements, transaction boundary and public API with an in-memory pg stub.
function fixture({ sameUrlCount = 0 } = {}) {
  const queries: string[] = [];
  const rows: unknown[][][] = [];
  const query = vi.fn(async (config: { text: string }) => {
    queries.push(config.text);
    if (config.text.startsWith("select pg_advisory_xact_lock(")) return { rows: [] };
    if (config.text.startsWith('select "id" from "posts" where')) {
      return { rows: Array.from({ length: sameUrlCount }, () => [postId]) };
    }
    return { rows: /returning|^select/i.test(config.text) ? (rows.shift() ?? []) : [] };
  });
  const db = drizzle({ query } as unknown as Pool);
  const secret = crypto.randomUUID();
  const app = createApp({
    resolveDbRunner: () => (fn) => fn(db),
    envReader: { getCorsOrigin: () => undefined, getInternalApiSecret: () => secret },
  });
  return { db, rows, queries, app, secret };
}

describe("Discord の挑戦の永続化", () => {
  it("Discordの内部認証を必須とし、Webからのガチャ操作や外部のID指定を受け付けない", async () => {
    const { app, queries, rows, secret } = fixture();
    const request = (path: string, body: unknown, auth = false) =>
      app.request("/api/" + path, {
        method: "POST",
        headers: auth ? { "X-Internal-Secret": secret } : {},
        body: JSON.stringify(body),
      });
    const path = "internal/activity/gacha";
    expect((await request(path, { discordId: person })).status).toBe(401);
    expect((await request("activity/gacha", { discordId: person })).status).toBe(404);
    expect(
      (
        await request(
          path,
          { discordId: person, action: { type: "retire", id, discordId: other } },
          true,
        )
      ).status,
    ).toBe(400);
    expect(queries).toHaveLength(0);
    rows.push([[person, first.history, started.active, 1, null]]);
    const response = await request(path, { discordId: person }, true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(started);
    rows.push([[person, first.history, started.active, 1, null]]);
    const locked = await request(
      path,
      {
        discordId: person,
        interactionId: "800000000000000001",
        action: { type: "draw", previous: id, level: "easy", locked: [] },
      },
      true,
    );
    expect(locked.status).toBe(409);
    expect(queries.at(-1)).toBe("rollback");
    const interactionId = "800000000000000001";
    rows.push([[person, first.history, null, 1, null, interactionId]]);
    const duplicate = await request(
      path,
      { discordId: person, interactionId, action: { type: "roll", level: "easy" } },
      true,
    );
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual(first);
    rows.push([[person, first.history, null, 1, null, "800000000000000002"]]);
    expect(
      (
        await request(
          path,
          { discordId: person, interactionId, action: { type: "roll", level: "easy" } },
          true,
        )
      ).status,
    ).toBe(409);
    expect(queries.some((q) => q.includes('update "gacha_players"'))).toBe(false);
  });
  it("紐付けを選択しなければ通常登録は挑戦状態に一切触れない", async () => {
    const { db, queries, rows } = fixture();
    const input = createPostInputSchema.parse({
      authorDiscordId: person,
      title: "猫",
      url: "https://example.com/cat",
    });
    rows.push([
      [
        postId,
        null,
        null,
        input.title,
        input.url,
        "",
        "wip",
        null,
        person,
        1,
        now.toISOString(),
        now.toISOString(),
      ],
    ]);
    const { post } = await commitPostCreation(input, db);
    expect(post.prompt).toBeUndefined();
    expect(queries.some((q) => q.includes("gacha_players"))).toBe(false);
  });
  it("終了済みの挑戦を指定した登録は別の挑戦に紐付かない", async () => {
    const { db, rows, queries } = fixture();
    rows.push([[started.active]]);
    const input = createPostInputSchema.parse({
      authorDiscordId: person,
      challengeId: crypto.randomUUID(),
      status: "published",
      title: "猫",
      url: "https://example.com/cat",
    });
    await expect(commitPostCreation(input, db)).rejects.toThrow("終了または変更");
    expect(queries.some((q) => q.startsWith('insert into "posts"'))).toBe(false);
    expect(queries.at(-1)).toBe("rollback");
  });
  it("challengeId 指定かつ status=wip はバックエンドでも拒否し、挑戦状態を維持する", async () => {
    const { db, queries } = fixture();
    await expect(
      commitPostCreation(
        {
          authorDiscordId: person,
          challengeId: started.active!.id,
          title: "開発中の挑戦作品",
          url: "https://example.com/wip",
          comment: "",
          status: "wip",
          tags: [],
        },
        db,
      ),
    ).rejects.toThrow("公開済み");
    expect(queries.some((q) => q.startsWith('insert into "posts"'))).toBe(false);
    expect(queries.some((q) => q.includes("gacha_players"))).toBe(false);
  });
  it("同じURLの既存作品が複数あるときは挑戦に紐付けない", async () => {
    const { db, queries } = fixture({ sameUrlCount: 2 });
    const input = createPostInputSchema.parse({
      authorDiscordId: person,
      challengeId: started.active!.id,
      status: "published",
      title: "猫",
      url: "https://example.com/cat",
    });
    await expect(commitPostCreation(input, db)).rejects.toMatchObject({
      code: "DUPLICATE_POST_URL",
      statusCode: 409,
    });
    expect(
      queries.some((q) => q.includes("gacha_players") || q.startsWith('insert into "posts"')),
    ).toBe(false);
    expect(queries.at(-1)).toBe("rollback");
  });

  it("紐付け成功時は作品と挑戦完了を同じトランザクションに保存", async () => {
    const { db, queries, rows } = fixture();
    const input = createPostInputSchema.parse({
      authorDiscordId: person,
      title: "猫",
      url: "https://example.com/",
      status: "published",
      challengeId: started.active!.id,
    });
    rows.push(
      [[started.active]],
      [
        [
          postId,
          first.history[0],
          null,
          input.title,
          input.url,
          "",
          "published",
          null,
          person,
          1,
          now.toISOString(),
          now.toISOString(),
        ],
      ],
    );
    const { post } = await commitPostCreation(input, db);
    expect(post.prompt?.theme).toBe(started.active?.theme);
    const update = queries.findIndex((q) => q.startsWith('update "gacha_players"'));
    expect(update).toBeGreaterThan(0);
    expect(queries.indexOf("commit")).toBeGreaterThan(update);
  });
});

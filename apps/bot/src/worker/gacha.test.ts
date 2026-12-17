import { describe, it, expect, vi } from "vitest";
import { GACHA_RULE_GROUPS, type GachaState } from "@logeek/shared";
import { activeChallenge, gachaPanel, parseGachaControl, processGacha } from "./gacha";
import type { DiscordWebhookEditPayload } from "./discord-rest";

const user = "123456789123456789";
const draw = {
  id: crypto.randomUUID(),
  theme: "猫",
  format: "ゲーム",
  rule: "音が鳴る",
  level: "easy" as const,
};
const ready: GachaState = { active: null, history: [draw], completedPostId: null };
const active: GachaState = {
  ...ready,
  active: {
    ...draw,
    id: crypto.randomUUID(),
    startedAt: "2026-12-15T00:00:00Z",
    endsAt: "2026-12-15T01:00:00Z",
  },
};
type PanelButton = { label: string; custom_id: string; disabled: boolean };
function buttons(panel: DiscordWebhookEditPayload) {
  const rows = panel.components ?? [];
  expect(rows.length).toBeLessThanOrEqual(5);
  const buttons = rows.flatMap((row) => {
    const controls = row.components as PanelButton[];
    expect(controls.length).toBeLessThanOrEqual(5);
    return controls;
  });
  expect(new Set(buttons.map((b) => b.custom_id)).size).toBe(buttons.length);
  for (const b of buttons) expect(b.custom_id.length).toBeLessThanOrEqual(100);
  return buttons;
}
function click(panel: DiscordWebhookEditPayload, label: string) {
  const button = buttons(panel).find((b) => b.label === label && !b.disabled);
  if (!button) throw new Error(label);
  const parsed = parseGachaControl(button.custom_id, user);
  if (!parsed) throw new Error("invalid button");
  return parsed;
}

describe("Discordのお題ガチャ", () => {
  it("難易度なしで再抽選し、2カテゴリ固定、解除、履歴を1つのパネルで扱う", () => {
    const initial = gachaPanel({ ...ready, history: [] }, user);
    expect(click(initial, "お題を引く").action).toEqual({
      type: "draw",
      previous: null,
      level: "easy",
      locked: [],
    });
    const first = gachaPanel(ready, user);
    const one = gachaPanel(ready, user, click(first, "テーマを固定"));
    const two = gachaPanel(ready, user, click(one, "制作形式を固定"));
    expect(click(two, "引き直す").action).toEqual({
      type: "draw",
      previous: draw.id,
      locked: ["theme", "format"],
      level: "easy",
    });
    expect(buttons(two).find((b) => b.label === "追加条件を固定")?.disabled).toBe(true);
    const ruleLocked = gachaPanel(ready, user, click(first, "追加条件を固定"));
    expect(click(ruleLocked, "引き直す").action).toMatchObject({ locked: ["rule"] });
    const history = gachaPanel(ready, user, click(two, "抽選履歴"));
    expect(history.content).toContain("1. 猫 × ゲーム × 音が鳴る");
    const unlocked = gachaPanel(ready, user, click(history, "🔒 テーマを解除"));
    expect(click(unlocked, "引き直す").action).toMatchObject({ locked: ["format"] });
  });
  it.each([null, 60, 90, 120])("任意タイマー %s で挑戦できる", (minutes) => {
    expect(
      click(gachaPanel(ready, user), minutes ? minutes + "分で挑戦" : "挑戦する").action,
    ).toEqual({ type: "start", id: draw.id, minutes });
  });
  it("挑戦中は抽選不可、リタイアは確認後のみ、完了時は再抽選可能", () => {
    const panel = gachaPanel(active, user);
    expect(panel.content).toContain("<t:");
    expect(buttons(panel).map((b) => b.label)).toEqual(["リタイア", "抽選履歴", "お題一覧"]);
    const confirm = click(panel, "リタイア");
    expect(confirm.action).toBeUndefined();
    const dialog = gachaPanel(active, user, confirm);
    expect(click(dialog, "リタイアする").action).toEqual({ type: "retire", id: active.active!.id });
    expect(click(dialog, "挑戦を続ける").action).toBeUndefined();
    const completed = gachaPanel({ ...ready, completedPostId: crypto.randomUUID() }, user);
    const deleted = gachaPanel({ ...ready, history: [{ ...draw, consumed: true }] }, user);
    expect(buttons(deleted).map((b) => b.label)).not.toContain("挑戦する");
    expect(completed.content).toContain("挑戦クリア");
    expect(click(completed, "お題を引く").action).toMatchObject({ previous: draw.id });
  });
  it("古い再抽選ボタンを解釈し、過去のお題は表示するが廃止項目の固定は無効", () => {
    const legacy = { ...draw, format: "楽器" };
    const state = { ...ready, history: [legacy] };
    const panel = gachaPanel(state, user);
    expect(buttons(panel).find((b) => b.label === "制作形式を固定")?.disabled).toBe(true);
    expect(panel.embeds?.[0]).toMatchObject({
      fields: expect.arrayContaining([expect.objectContaining({ value: "楽器" })]),
    });
    expect(
      parseGachaControl("gacha:" + user + ":chaos:" + draw.id + ":0:0", user)?.action,
    ).toMatchObject({ type: "draw", previous: draw.id, level: "chaos" });
  });
  it("お題一覧は全項目を表示し、Backendに接続せず自身のパネルだけを切り替える", async () => {
    const fetch = vi.fn();
    const button = buttons(gachaPanel(ready, user)).find((b) => b.label === "お題一覧")!;
    const panel = await processGacha(
      { fetch },
      "test",
      user,
      "800000000000000001",
      button.custom_id,
    );
    expect(panel.content).toContain("ギャンブル、なぞなぞ");
    expect(panel.content).toContain("Webアプリ、ゲーム、Bot");
    for (const { label, items } of GACHA_RULE_GROUPS) {
      expect(panel.content).toContain(label);
      expect(panel.content).toContain(items.join("、"));
    }
    expect(panel.content?.length).toBeLessThanOrEqual(2000);
    expect(click(panel, "ガチャに戻る")).toMatchObject({ view: "main", target: draw.id });
    expect(parseGachaControl(button.custom_id, "123456789123456780")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("古い操作の409は状態を再取得して表示し、再試行で更新しない", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json(active));
    const button = buttons(gachaPanel(ready, user)).find((b) => b.label === "挑戦する")!;
    const panel = await processGacha(
      { fetch },
      crypto.randomUUID(),
      user,
      "800000000000000001",
      button.custom_id,
    );
    expect(panel.content).toContain("挑戦中");
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ discordId: "123456789123456789" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("不正なボタンからはDBを操作しない", async () => {
    const fetch = vi.fn();
    await processGacha(
      { fetch },
      crypto.randomUUID(),
      user,
      "800000000000000001",
      "gacha:retire:new:0:0",
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
it("Discordのモーダル準備はバックエンドが中断を無視しても期限内に打ち切る", async () => {
  vi.useFakeTimers();
  try {
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    const result = expect(
      activeChallenge({ fetch }, crypto.randomUUID(), user, 500),
    ).rejects.toThrow("Modal deadline");
    await vi.advanceTimersByTimeAsync(500);
    await result;
  } finally {
    vi.useRealTimers();
  }
});

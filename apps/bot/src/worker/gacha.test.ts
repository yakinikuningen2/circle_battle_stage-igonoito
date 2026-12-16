import { describe, it, expect, vi } from "vitest";
import type { GachaState } from "@logeek/shared";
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
type PanelButton = { label: string; custom_id?: string; url?: string };
const url = "https://log.example.com/?gacha=1";

function buttons(panel: DiscordWebhookEditPayload) {
  return panel.components?.flatMap((row) => row.components as PanelButton[]) ?? [];
}

function click(panel: DiscordWebhookEditPayload, label: string) {
  const id = buttons(panel).find((b) => b.label === label)?.custom_id;
  if (!id || id.length > 100) throw new Error(label);
  const parsed = parseGachaControl(id, user);
  if (!parsed) throw new Error("invalid button");
  return parsed;
}

describe("Discordのお題ガチャ", () => {
  it("古い抽選結果も履歴に残し、ガチャと挑戦開始はLOGに集約する", () => {
    const legacy = { ...draw, theme: "宇宙", rule: "無駄に豪華", level: "chaos" as const };
    const state = { ...ready, history: [legacy, draw] };
    const panel = gachaPanel(state, user, undefined, url);
    expect(panel.embeds).toEqual([]);
    expect(buttons(panel).map((b) => b.label)).toEqual(["お題ガチャを引く", "抽選履歴"]);
    expect(buttons(panel)[0]).toEqual({ type: 2, style: 5, label: "お題ガチャを引く", url });
    const history = gachaPanel(state, user, click(panel, "抽選履歴"), url);
    expect(history.content).toContain("1. 宇宙 × ゲーム × 無駄に豪華");
    expect(history.content).toContain("2. 猫 × ゲーム × 音が鳴る");
    expect(history.content).not.toMatch(/カオス|ゆるめ/);
    expect(click(history, "履歴を閉じる").view).toBe("main");
  });

  it.each(["easy", "chaos", "start"])("旧ボタン %s は更新せず、LOGへ案内する", async (op) => {
    const fetch = vi.fn();
    const customId = `gacha:${user}:${op}:${draw.id}:0:${op === "start" ? "60" : "0"}`;
    const panel = await processGacha(
      { fetch },
      crypto.randomUUID(),
      user,
      "800000000000000001",
      customId,
      url,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(buttons(panel)).toEqual([{ type: 2, style: 5, label: "お題ガチャを引く", url }]);
  });

  it("挑戦中は抽選不可、リタイアは確認後のみ、完了時はLOGへ案内", () => {
    const panel = gachaPanel(active, user, undefined, url);
    expect(panel.content).toContain("<t:");
    expect(buttons(panel).map((b) => b.label)).toEqual(["リタイア", "抽選履歴"]);
    const confirm = click(panel, "リタイア");
    expect(confirm.action).toBeUndefined();
    const dialog = gachaPanel(active, user, confirm);
    expect(click(dialog, "リタイアする").action).toEqual({ type: "retire", id: active.active!.id });
    expect(click(dialog, "挑戦を続ける").action).toBeUndefined();
    const completed = gachaPanel(
      { ...ready, completedPostId: crypto.randomUUID() },
      user,
      undefined,
      url,
    );
    const deleted = gachaPanel({ ...ready, history: [{ ...draw, consumed: true }] }, user);
    expect(buttons(deleted).map((b) => b.label)).not.toContain("挑戦する");
    expect(completed.content).toContain("挑戦クリア");
    expect(buttons(completed)[0]?.url).toBe(url);
  });

  it("古いリタイアボタンの409は状態を再取得して表示し、再試行で更新しない", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json(active));
    const panel = await processGacha(
      { fetch },
      crypto.randomUUID(),
      user,
      "800000000000000001",
      `gacha:${user}:retire:${draw.id}:0:0`,
    );
    expect(panel.content).toContain("挑戦中");
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ discordId: user });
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

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogGacha, logGachaEntry, logGachaPhase } from "./log-gacha";
import { DiscordGachaActivity } from "./web-gacha";

describe("LOGのWebガチャ", () => {
  it("DiscordリンクのURLまたは通常のボタンからモーダルへ案内する", () => {
    expect(logGachaEntry("?gacha=1")).toEqual({ open: true, error: "" });
    expect(logGachaEntry("?gacha=0").open).toBe(false);
    expect(logGachaEntry("?gacha=1&gachaError=forbidden").error).toContain("ロール");
    expect(logGachaEntry("?gacha=1&gachaError=constructor").error).toBe("");
    const html = renderToStaticMarkup(<LogGacha />);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain("お題ガチャを閉じる");
    expect(html).toContain("効果音");
    expect(html).not.toContain("お題をコピー");
  });

  it("アニメーションが終わっても、カプセルを押すまで開封しない", () => {
    expect(logGachaPhase("idle", "draw")).toBe("drawing");
    expect(logGachaPhase("drawing", "motion-finished")).toBe("capsule");
    expect(logGachaPhase("capsule", "motion-finished")).toBe("capsule");
    expect(logGachaPhase("capsule", "open")).toBe("opening");
    expect(logGachaPhase("opening", "motion-finished")).toBe("revealed");
    expect(logGachaPhase("idle", "draw", true)).toBe("capsule");
    expect(logGachaPhase("capsule", "open", true)).toBe("revealed");
  });

  it("旧Activityは公開済みのプレビュー動作のまま", () => {
    const html = renderToStaticMarkup(<DiscordGachaActivity />);
    expect(html).toContain('data-machine="glass-chamber"');
    expect(html).toContain("挑戦には引き継がれません");
    expect(html).not.toContain("Discordでログイン");
  });
});

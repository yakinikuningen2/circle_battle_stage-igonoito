import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LogGacha, logGachaConfirmationMessage, logGachaEntry, logGachaPhase } from "./log-gacha";
import { LogGachaMachine } from "./log-gacha-machine";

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

  it("登録とDiscord通知の不明を区別する", () => {
    expect(logGachaConfirmationMessage({ challengeId: "r1", notification: "sent" })).toBe(
      "開発中として掲載しました。",
    );
    for (const notification of ["failed", "already_started"] as const) {
      const message = logGachaConfirmationMessage({ challengeId: "r1", notification });
      expect(message).toContain("開発中として掲載");
      expect(message).toContain("Discordへの通知は確認できませんでした");
    }
  });

  it("描画用の筐体にハンドルとカプセルの取り出し口がある", () => {
    const html = renderToStaticMarkup(<LogGachaMachine phase="drawing" />);
    expect(html).toContain('data-machine="glass-chamber"');
    expect(html).toContain('data-part="control-panel"');
    expect(html).toContain('data-part="capsule-arch"');
  });
});

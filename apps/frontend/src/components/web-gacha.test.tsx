import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DiscordGachaActivity, nextGachaPhase, WebGacha } from "./web-gacha";

describe("Web のお題ガチャ", () => {
  it("1回の操作で、落下・着地・開封を経て結果が出る", () => {
    expect(nextGachaPhase("idle", "motion-finished")).toBe("idle");
    expect(nextGachaPhase("idle", "draw")).toBe("drawing");
    expect(nextGachaPhase("drawing", "motion-finished")).toBe("capsule");
    expect(nextGachaPhase("capsule", "motion-finished")).toBe("opening");
    expect(nextGachaPhase("opening", "motion-finished")).toBe("revealed");
    expect(nextGachaPhase("revealed", "draw")).toBe("drawing");
  });

  it.each(["drawing", "capsule", "opening"] as const)("演出中は再操作を無視する: %s", (phase) => {
    expect(nextGachaPhase(phase, "draw")).toBe(phase);
  });

  it("動きを減らす設定では初回と引き直しのどちらも待ち時間を省く", () => {
    expect(nextGachaPhase("idle", "draw", true)).toBe("revealed");
    expect(nextGachaPhase("revealed", "draw", true)).toBe("revealed");
  });

  it("初期画面にモーダルの名前と閉じる操作があり、結果は表示しない", () => {
    const html = renderToStaticMarkup(<WebGacha />);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain("<dialog");
    expect(html).toContain("お題ガチャを閉じる");
    expect(html).toContain("ガチャを回す");
    expect(html).not.toContain("カプセルを開ける");
    expect(html).toContain("Webのお題はDiscordに引き継がれません");
    expect(html).not.toContain("今回のお題");
  });
});

describe("Discord Activity", () => {
  it("専用画面はダイアログを経ずにガチャを表示し、挑戦とは分離する", () => {
    const html = renderToStaticMarkup(<DiscordGachaActivity />);
    expect(html).toContain("<main");
    expect(html).toContain("ガチャを回す");
    expect(html).toContain('data-machine="glass-chamber"');
    expect(html).toContain('data-part="flared-base"');
    expect(html).toContain('data-part="control-panel"');
    expect(html).toContain('data-part="capsule-arch"');
    expect(html).not.toContain("ハンドルを回す");
    expect(html).toContain("挑戦には引き継がれません");
    expect(html).not.toContain("<dialog");
    expect(html).not.toContain("今回のお題");
  });
});

import { describe, expect, it } from "vitest";
import { promptSchema } from "./activity-schema";
import { drawGachaPrompt, gachaPool } from "./gacha-pool";

describe("Web / Discord 共通のお題プール", () => {
  it("指定された値が順番どおり・過不足なく使用される", () => {
    expect(gachaPool.theme.join("、")).toBe(
      "食べ物、睡眠、猫、お金、時間、暇、天気、運、音、数字、言葉、スマホ、課題、遅刻、二度寝、言い訳、忘れ物、やる気、休日、買い物",
    );
    expect(gachaPool.format.join("、")).toBe(
      "Webアプリ、ゲーム、Bot、CLI、時計、おみくじ、楽器、日記",
    );
    expect(gachaPool.rule.join("、")).toBe("絵文字を使う、色は3色まで、音が鳴る");
    expect(drawGachaPrompt({ random: () => 0 })).toEqual({
      theme: "食べ物",
      format: "Webアプリ",
      rule: "絵文字を使う",
      level: "easy",
    });
    expect(drawGachaPrompt({ level: "chaos", random: () => 0.999 })).toEqual({
      theme: "買い物",
      format: "日記",
      rule: "音が鳴る",
      level: "chaos",
    });
  });
  it("既存履歴は読み込めるが、プールから外れた値は次の抽選に入らない", () => {
    const legacy = { theme: "宇宙", format: "Bot", rule: "操作は1回だけ", level: "chaos" as const };
    expect(promptSchema.parse(legacy)).toEqual(legacy);
    const result = drawGachaPrompt({
      previous: legacy,
      locked: ["theme", "rule"],
      random: () => 0,
    });
    expect(result).toMatchObject({ theme: "食べ物", rule: "絵文字を使う" });
    expect(result.format).not.toBe("Bot");
  });
  it("固定した有効な値だけを引き継ぐ", () => {
    const first = drawGachaPrompt({ random: () => 0 });
    const again = drawGachaPrompt({ previous: first, locked: ["format"], random: () => 0 });
    expect(again.format).toBe(first.format);
    expect(again.theme).not.toBe(first.theme);
    expect(again.rule).not.toBe(first.rule);
  });
});

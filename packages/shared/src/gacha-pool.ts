import type { Prompt } from "./activity-schema";

type Category = "theme" | "format" | "rule";

export const gachaPool: Readonly<Record<Category, readonly string[]>> = {
  theme: [
    "食べ物",
    "睡眠",
    "猫",
    "お金",
    "時間",
    "暇",
    "天気",
    "運",
    "音",
    "数字",
    "言葉",
    "スマホ",
    "課題",
    "遅刻",
    "二度寝",
    "言い訳",
    "忘れ物",
    "やる気",
    "休日",
    "買い物",
  ],
  format: ["Webアプリ", "ゲーム", "Bot", "CLI", "時計", "おみくじ", "楽器", "日記"],
  rule: ["絵文字を使う", "色は3色まで", "音が鳴る"],
};

export function isGachaChoice(key: Category, value: string) {
  return gachaPool[key].includes(value);
}

/**
 * Web and Discord use the same pool. The level field remains only for the
 * persisted and wire formats; it does not change the choices.
 */
export function drawGachaPrompt({
  previous,
  locked = [],
  level = "easy",
  random = Math.random,
}: {
  previous?: Prompt;
  locked?: readonly Category[];
  level?: Prompt["level"];
  random?: () => number;
} = {}): Prompt {
  const choose = (key: Category): string => {
    const old = previous?.[key];
    if (old !== undefined && locked.includes(key) && isGachaChoice(key, old)) return old;
    const choices = gachaPool[key].filter((value) => value !== old);
    return choices[Math.floor(random() * choices.length)]!;
  };
  return { level, theme: choose("theme"), format: choose("format"), rule: choose("rule") };
}

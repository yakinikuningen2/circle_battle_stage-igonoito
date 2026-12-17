// Current catalog for new draws. Saved challenges and history keep their original text.
export const GACHA_THEMES = [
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
  "課題",
  "遅刻",
  "二度寝",
  "言い訳",
  "忘れ物",
  "やる気",
  "休日",
  "買い物",
  "ギャンブル",
  "なぞなぞ",
] as const;

export const GACHA_FORMATS = ["Webアプリ", "ゲーム", "Bot"] as const;

export const GACHA_RULE_GROUPS = [
  { label: "演出・デザイン", items: ["絵文字を使う", "色は3色まで", "音が鳴る"] },
  {
    label: "機能・体験",
    items: [
      "誰かと共有できる",
      "使うたびに記録が残る",
      "ランダムに変化する",
      "時間によって変わる",
      "入力した内容が結果に反映される",
      "外部の情報を取り込む",
      "使う人によって結果が変わる",
      "何かを集められる",
      "他の人の結果と比べられる",
      "使うほど変化する",
    ],
  },
] as const;

export const GACHA_RULES = [...GACHA_RULE_GROUPS[0].items, ...GACHA_RULE_GROUPS[1].items] as const;

export const GACHA_CATALOG = {
  theme: GACHA_THEMES,
  format: GACHA_FORMATS,
  rule: GACHA_RULES,
} as const;

export function isCurrentGachaItem(category: keyof typeof GACHA_CATALOG, value: string): boolean {
  return GACHA_CATALOG[category].some((item: string) => item === value);
}

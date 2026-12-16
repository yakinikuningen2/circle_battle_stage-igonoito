import { z } from "zod";
import { drawSchema, publicChallengeSchema } from "./activity-schema";

// The legacy Discord command has a separate, unchanged pool.
export const webGachaPool = {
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
} as const;
export const webGachaPromptSchema = z
  .object({
    theme: z.enum(webGachaPool.theme),
    format: z.enum(webGachaPool.format),
    rule: z.enum(webGachaPool.rule),
  })
  .strict();
export const webGachaDraftResponseSchema = z
  .object({
    prompt: webGachaPromptSchema,
    ticket: z.string().regex(/^[\w-]{40,4096}$/),
    displayName: z.string().min(1).max(100),
  })
  .strict();
export const webGachaDrawInputSchema = z.object({}).strict();
export const webGachaConfirmInputSchema = webGachaDraftResponseSchema.pick({ ticket: true });
export const webGachaConfirmResponseSchema = publicChallengeSchema;
export const webGachaDraftSchema = z
  .object({
    draw: drawSchema.strict().refine((value) => {
      const { id: _id, level, ...prompt } = value;
      return level === "easy" && webGachaPromptSchema.safeParse(prompt).success;
    }),
    previous: z.string().uuid().nullable(),
    previousConsumed: z.boolean(),
    completedPostId: z.string().uuid().nullable(),
  })
  .strict();
export type WebGachaDraft = z.infer<typeof webGachaDraftSchema>;
export type WebGachaDraftResponse = z.infer<typeof webGachaDraftResponseSchema>;

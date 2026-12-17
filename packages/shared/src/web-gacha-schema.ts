import { z } from "zod";
import { drawSchema, publicChallengeSchema } from "./activity-schema";
import { GACHA_CATALOG } from "./gacha-catalog";

export const webGachaPool = GACHA_CATALOG;
export const webGachaPromptSchema = z
  .object({
    theme: z.enum(webGachaPool.theme),
    format: z.enum(webGachaPool.format),
    rule: z.enum(webGachaPool.rule),
  })
  .strict();

// Read the previous Backend's results during a Web-first rollout; accept still-valid
// signed tickets issued on the prior catalog. These values never enter fresh draws.
const webGachaCompatiblePromptSchema = webGachaPromptSchema.extend({
  theme: z.enum([...webGachaPool.theme, "スマホ"]),
  format: z.enum([...webGachaPool.format, "CLI", "時計", "おみくじ", "楽器", "日記"]),
});
export const webGachaDraftResponseSchema = z
  .object({
    prompt: webGachaCompatiblePromptSchema,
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
      return level === "easy" && webGachaCompatiblePromptSchema.safeParse(prompt).success;
    }),
    previous: z.string().uuid().nullable(),
    previousConsumed: z.boolean(),
    completedPostId: z.string().uuid().nullable(),
  })
  .strict();
export type WebGachaDraft = z.infer<typeof webGachaDraftSchema>;
export type WebGachaDraftResponse = z.infer<typeof webGachaDraftResponseSchema>;

import { z } from "zod";

export const categoryKeys = ["theme", "format", "rule"] as const;
export const categories = { theme: "テーマ", format: "制作形式", rule: "追加条件" };
// For persisted prompts and old Discord payloads only. New draws have a single pool.
const levelSchema = z.enum(["easy", "chaos"]);
export const promptSchema = z.object({
  level: levelSchema,
  theme: z.string(),
  format: z.string(),
  rule: z.string(),
});
export type Prompt = z.infer<typeof promptSchema>;
export const drawSchema = promptSchema.extend({ id: z.string().uuid() });
export type Draw = z.infer<typeof drawSchema>;
export const timerMinutes = [60, 90, 120] as const;
export const challengerSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  avatar: z
    .string()
    .regex(/^(a_)?[a-f0-9]{32}$/)
    .nullable(),
  guildId: z
    .string()
    .regex(/^[1-9][0-9]{16,19}$/)
    .optional(),
});
export type Challenger = z.infer<typeof challengerSchema>;
export const publicChallengeSchema = drawSchema.extend({
  startedAt: z.string().datetime(),
  displayName: challengerSchema.shape.displayName,
});
export type PublicChallenge = z.infer<typeof publicChallengeSchema>;
export const gachaActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("roll"), level: levelSchema }).strict(),
  z
    .object({
      type: z.literal("draw"),
      level: levelSchema,
      previous: z.string().uuid().nullable(),
      locked: z.array(z.enum(categoryKeys)).max(2),
    })
    .strict(),
  z
    .object({
      type: z.literal("start"),
      id: z.string().uuid(),
      minutes: z.union([z.literal(60), z.literal(90), z.literal(120)]).nullable(),
    })
    .strict(),
  z.object({ type: z.literal("retire"), id: z.string().uuid() }).strict(),
]);
export type GachaAction = z.infer<typeof gachaActionSchema>;
export const gachaStateSchema = z.object({
  history: z.array(drawSchema.extend({ consumed: z.literal(true).optional() })),
  active: drawSchema
    .extend({
      challenger: challengerSchema.optional(),
      startedAt: z.string().datetime(),
      endsAt: z.string().datetime().nullable(),
    })
    .nullable(),
  completedPostId: z.string().uuid().nullable(),
});
export type GachaState = z.infer<typeof gachaStateSchema>;

export const discordIdSchema = z.string().regex(/^[1-9][0-9]{16,19}$/);

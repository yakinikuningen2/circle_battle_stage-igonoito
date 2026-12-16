import { z } from "zod";
import { categoryKeys, drawSchema, isGachaChoice } from "@logeek/shared";

export const webDraftSchema = z
  .object({
    draw: drawSchema
      .strict()
      .refine(
        (draw) =>
          draw.level === "easy" && categoryKeys.every((key) => isGachaChoice(key, draw[key])),
      ),
    previous: z.string().uuid().nullable(),
    previousConsumed: z.boolean(),
    completedPostId: z.string().uuid().nullable(),
  })
  .strict();
export type WebDraft = z.infer<typeof webDraftSchema>;

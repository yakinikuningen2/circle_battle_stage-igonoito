import type { ZodType, ZodTypeDef } from "zod";
import { AppError } from "../errors/app-error";

export const validateInput = <T>(schema: ZodType<T, ZodTypeDef, unknown>, input: unknown): T => {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  const flattened = result.error.flatten();
  const details: Record<string, string[]> = {};

  for (const [key, messages] of Object.entries(flattened.fieldErrors)) {
    if (Array.isArray(messages) && messages.length > 0) {
      details[key] = messages;
    }
  }

  const hasFieldErrors = Object.keys(details).length > 0;
  const formErrorMessage = flattened.formErrors.find((msg) => msg.trim().length > 0);

  throw new AppError({
    statusCode: 400,
    code: "BAD_REQUEST",
    message: !hasFieldErrors && formErrorMessage ? formErrorMessage : "入力値が不正です",
    ...(hasFieldErrors ? { details } : {}),
  });
};

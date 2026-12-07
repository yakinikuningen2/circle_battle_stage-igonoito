import type { Context } from "hono";
import { AppError } from "../errors/app-error";

export const parseJsonBody = async (c: Context): Promise<unknown> => {
  try {
    return await c.req.json();
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new AppError({
        statusCode: 400,
        code: "BAD_REQUEST",
        message: "リクエストボディのJSON形式が不正です",
      });
    }
    throw err;
  }
};

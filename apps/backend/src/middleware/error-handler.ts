import type { ApiErrorCode, ApiErrorResponse } from "@logeek/shared";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { AppError } from "../errors/app-error";

const mapStatusToErrorCode = (status: number): ApiErrorCode => {
  switch (status) {
    case 400:
      return "BAD_REQUEST";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    default:
      return "INTERNAL_SERVER_ERROR";
  }
};

const toFieldDetails = (error: ZodError): Record<string, string[]> => {
  const flattened = error.flatten().fieldErrors;
  const details: Record<string, string[]> = {};

  for (const [key, messages] of Object.entries(flattened)) {
    if (Array.isArray(messages) && messages.length > 0) {
      details[key] = messages;
    }
  }

  return details;
};

export const handleError = (err: Error, c: Context): Response => {
  if (err instanceof AppError) {
    const body: ApiErrorResponse = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
    return c.json(body, err.statusCode);
  }

  if (err instanceof ZodError) {
    const details = toFieldDetails(err);
    const body: ApiErrorResponse = {
      error: {
        code: "BAD_REQUEST",
        message: "入力値が不正です",
        ...(Object.keys(details).length > 0 ? { details } : {}),
      },
    };
    return c.json(body, 400);
  }

  if (err instanceof SyntaxError) {
    const body: ApiErrorResponse = {
      error: {
        code: "BAD_REQUEST",
        message: "リクエストボディのJSON形式が不正です",
      },
    };
    return c.json(body, 400);
  }

  if (err instanceof HTTPException) {
    const status = err.status as ContentfulStatusCode;
    const body: ApiErrorResponse = {
      error: {
        code: mapStatusToErrorCode(status),
        message: status >= 500 ? "サーバー内部でエラーが発生しました" : err.message,
      },
    };
    return c.json(body, status);
  }

  console.error("Unhandled backend error:", err.message);

  const body: ApiErrorResponse = {
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "サーバー内部でエラーが発生しました",
    },
  };
  return c.json(body, 500);
};

export const handleNotFound = (c: Context): Response => {
  const body: ApiErrorResponse = {
    error: {
      code: "NOT_FOUND",
      message: "指定されたリソースが見つかりません",
    },
  };
  return c.json(body, 404);
};

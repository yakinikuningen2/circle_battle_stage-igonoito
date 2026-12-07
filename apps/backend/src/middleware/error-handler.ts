import type { ApiErrorCode, ApiErrorResponse } from "@logeek/shared";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { AppError } from "../errors/app-error";

const INTERNAL_ERROR_MESSAGE = "サーバー内部でエラーが発生しました";
const DEFAULT_CLIENT_ERROR_MESSAGE = "リクエストエラーが発生しました";
const CLIENT_ERROR_ALLOWED_HEADERS = ["www-authenticate", "allow", "retry-after"] as const;
const SERVICE_UNAVAILABLE_ALLOWED_HEADERS = ["retry-after"] as const;

const pickAllowedExceptionHeaders = (sourceHeaders: Headers, status: number): Headers => {
  const headers = new Headers();
  const allowedNames =
    status >= 500
      ? status === 503
        ? SERVICE_UNAVAILABLE_ALLOWED_HEADERS
        : []
      : CLIENT_ERROR_ALLOWED_HEADERS;

  for (const name of allowedNames) {
    const value = sourceHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }

  return headers;
};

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
      if (status >= 400 && status < 500) {
        return "CLIENT_ERROR";
      }
      return "INTERNAL_SERVER_ERROR";
  }
};

const logServerError = (err: Error, c: Context, status: number): void => {
  // 機密情報を含む可能性があるため、例外メッセージ本文はログに出力しない
  console.error("Backend server error", {
    name: err.name,
    status,
    method: c.req.method,
    path: c.req.path,
  });
};

const buildJsonErrorResponse = (
  body: ApiErrorResponse,
  status: number,
  sourceHeaders?: Headers,
): Response => {
  const headers = sourceHeaders
    ? pickAllowedExceptionHeaders(sourceHeaders, status)
    : new Headers();
  headers.set("Content-Type", "application/json; charset=UTF-8");

  return new Response(JSON.stringify(body), {
    status,
    headers,
  });
};

export const handleError = (err: Error, c: Context): Response => {
  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logServerError(err, c, err.statusCode);
      const body: ApiErrorResponse = {
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: INTERNAL_ERROR_MESSAGE,
        },
      };
      return c.json(body, err.statusCode);
    }

    const body: ApiErrorResponse = {
      error: {
        code: err.code,
        message: err.message.trim() || DEFAULT_CLIENT_ERROR_MESSAGE,
        ...(err.details ? { details: err.details } : {}),
      },
    };
    return c.json(body, err.statusCode);
  }

  if (err instanceof HTTPException) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 500;

    if (status >= 500) {
      logServerError(err, c, status);
    }

    const body: ApiErrorResponse = {
      error: {
        code: mapStatusToErrorCode(status),
        message:
          status >= 500
            ? INTERNAL_ERROR_MESSAGE
            : err.message.trim() || DEFAULT_CLIENT_ERROR_MESSAGE,
      },
    };

    return buildJsonErrorResponse(body, status, err.res?.headers);
  }

  logServerError(err, c, 500);

  const body: ApiErrorResponse = {
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: INTERNAL_ERROR_MESSAGE,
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

import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

const POC_TOKEN_HEADER = "x-poc-token";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PREFIX = "Bearer ";

export interface PocAuthBindings {
  POC_API_TOKEN?: string;
}

const extractToken = (headers: {
  pocToken: string | undefined;
  authorization: string | undefined;
}): string | null => {
  if (headers.pocToken !== undefined) {
    const trimmed = headers.pocToken.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  if (headers.authorization !== undefined) {
    if (!headers.authorization.startsWith(BEARER_PREFIX)) {
      return null;
    }
    const token = headers.authorization.slice(BEARER_PREFIX.length).trim();
    return token.length > 0 ? token : null;
  }

  return null;
};

export const constantTimeEqual = (a: string, b: string): boolean => {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
};

export const pocAuthMiddleware: MiddlewareHandler<{ Bindings: PocAuthBindings }> = async (
  c,
  next,
) => {
  const configuredToken = c.env.POC_API_TOKEN?.trim();
  if (!configuredToken) {
    return c.json(
      {
        error: {
          code: "CONFIG_ERROR",
          message: "POC_API_TOKEN が設定されていません",
        },
      },
      500,
    );
  }

  const providedToken = extractToken({
    pocToken: c.req.header(POC_TOKEN_HEADER),
    authorization: c.req.header(AUTHORIZATION_HEADER),
  });

  if (providedToken === null) {
    return c.json(
      {
        error: {
          code: "UNAUTHORIZED",
          message: "PoC API 認証トークンが必要です",
        },
      },
      401,
    );
  }

  if (!constantTimeEqual(providedToken, configuredToken)) {
    return c.json(
      {
        error: {
          code: "FORBIDDEN",
          message: "PoC API 認証に失敗しました",
        },
      },
      403,
    );
  }

  await next();
};

import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { AppError } from "../errors/app-error";
import { nodeRuntimeEnvReader, type BackendAppEnv, type RuntimeEnvReader } from "../types/bindings";

const INTERNAL_SECRET_HEADER = "x-internal-secret";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PREFIX = "Bearer ";

const extractToken = (headers: {
  internalSecret: string | undefined;
  authorization: string | undefined;
}): string | null => {
  if (headers.internalSecret !== undefined) {
    const trimmed = headers.internalSecret.trim();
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

const constantTimeEqual = (a: string, b: string): boolean => {
  // 文字列長の違いによるタイミング差を防ぐため固定長ダイジェスト同士を比較する
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
};

export interface InternalAuthMiddlewareOptions {
  expectedSecret?: string;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret">;
}

export const createInternalAuthMiddleware = (
  expectedSecretOrOptions?: string | InternalAuthMiddlewareOptions,
): MiddlewareHandler<BackendAppEnv> => {
  const options: InternalAuthMiddlewareOptions =
    typeof expectedSecretOrOptions === "string"
      ? { expectedSecret: expectedSecretOrOptions }
      : (expectedSecretOrOptions ?? {});
  const envReader = options.envReader ?? nodeRuntimeEnvReader;

  return async (c, next) => {
    const configuredSecret = (
      options.expectedSecret ?? envReader.getInternalApiSecret(c.env)
    )?.trim();
    if (!configuredSecret) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "内部認証の設定が不足しています",
      });
    }

    const providedToken = extractToken({
      internalSecret: c.req.header(INTERNAL_SECRET_HEADER),
      authorization: c.req.header(AUTHORIZATION_HEADER),
    });

    if (providedToken === null) {
      throw new AppError({
        statusCode: 401,
        code: "UNAUTHORIZED",
        message: "内部API認証トークンが必要です",
      });
    }

    if (!constantTimeEqual(providedToken, configuredSecret)) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "内部API認証に失敗しました",
      });
    }

    await next();
  };
};

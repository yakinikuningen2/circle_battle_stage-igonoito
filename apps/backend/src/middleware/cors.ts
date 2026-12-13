import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import {
  nodeRuntimeEnvReader,
  type BackendAppEnv,
  type BackendBindings,
  type RuntimeEnvReader,
} from "../types/bindings";

const DEFAULT_CORS_ORIGIN = "http://localhost:3000";

export const normalizeOrigin = (rawOrigin: string): string | null => {
  const trimmed = rawOrigin.trim();
  if (trimmed.length === 0) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    return url.origin === "null" ? null : url.origin;
  } catch {
    return null;
  }
};

export const parseAllowedOrigins = (rawOrigins?: string): string[] => {
  const value = rawOrigins?.trim() || DEFAULT_CORS_ORIGIN;
  return value
    .split(",")
    .map(normalizeOrigin)
    .filter((origin): origin is string => origin !== null);
};

export interface CorsMiddlewareOptions {
  allowedOrigins?: string[];
  envReader?: Pick<RuntimeEnvReader, "getCorsOrigin">;
}

const toBackendBindings = (rawEnv: unknown): BackendBindings | undefined => {
  if (typeof rawEnv !== "object" || rawEnv === null) {
    return undefined;
  }
  const record = rawEnv as Record<string, unknown>;
  const corsOrigin = typeof record.CORS_ORIGIN === "string" ? record.CORS_ORIGIN : undefined;
  const internalApiSecret =
    typeof record.INTERNAL_API_SECRET === "string" ? record.INTERNAL_API_SECRET : undefined;
  return {
    ...(corsOrigin !== undefined ? { CORS_ORIGIN: corsOrigin } : {}),
    ...(internalApiSecret !== undefined ? { INTERNAL_API_SECRET: internalApiSecret } : {}),
  };
};

export const createCorsMiddleware = (
  allowedOriginsOrOptions?: string[] | CorsMiddlewareOptions,
): MiddlewareHandler<BackendAppEnv> => {
  const options: CorsMiddlewareOptions = Array.isArray(allowedOriginsOrOptions)
    ? { allowedOrigins: allowedOriginsOrOptions }
    : (allowedOriginsOrOptions ?? {});

  const normalizedOverrides = options.allowedOrigins
    ?.map(normalizeOrigin)
    .filter((origin): origin is string => origin !== null);
  const envReader = options.envReader ?? nodeRuntimeEnvReader;

  const baseCors = cors({
    origin: (origin, c) => {
      const normalizedIncoming = normalizeOrigin(origin);
      if (!normalizedIncoming) {
        return "";
      }
      const rawOrigins = envReader.getCorsOrigin(toBackendBindings(c.env));
      const origins = normalizedOverrides ?? parseAllowedOrigins(rawOrigins);
      return origins.includes(normalizedIncoming) ? origin : "";
    },
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Internal-Secret"],
  });

  return async (c, next) => {
    // WebSocket Upgrade(101) ではレスポンス再構築による webSocket ハンドル欠落を防ぐため
    // Hono の cors 後処理（Vary 追記）をスキップし、Origin 検証は /api/events 側で実施する
    if (c.req.header("Upgrade")?.toLowerCase() === "websocket") {
      await next();
      return;
    }
    return baseCors(c, next);
  };
};

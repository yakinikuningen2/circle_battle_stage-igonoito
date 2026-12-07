import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";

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

export const createCorsMiddleware = (allowedOrigins?: string[]): MiddlewareHandler => {
  const normalizedOverrides = allowedOrigins
    ?.map(normalizeOrigin)
    .filter((origin): origin is string => origin !== null);

  return cors({
    origin: (origin) => {
      const normalizedIncoming = normalizeOrigin(origin);
      if (!normalizedIncoming) {
        return "";
      }
      const origins = normalizedOverrides ?? parseAllowedOrigins(process.env.CORS_ORIGIN);
      return origins.includes(normalizedIncoming) ? origin : "";
    },
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Internal-Secret"],
  });
};

import type { MiddlewareHandler } from "hono";
import { cors } from "hono/cors";

const DEFAULT_CORS_ORIGIN = "http://localhost:3000";

export const parseAllowedOrigins = (rawOrigins?: string): string[] => {
  const value = rawOrigins?.trim() || DEFAULT_CORS_ORIGIN;
  return value
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter((origin) => origin.length > 0);
};

export const createCorsMiddleware = (allowedOrigins?: string[]): MiddlewareHandler => {
  return cors({
    origin: (origin) => {
      const origins = allowedOrigins ?? parseAllowedOrigins(process.env.CORS_ORIGIN);
      return origins.includes(origin) ? origin : "";
    },
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Internal-Secret"],
  });
};

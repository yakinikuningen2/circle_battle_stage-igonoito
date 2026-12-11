import { Hono } from "hono";
import { AppError } from "../errors/app-error";
import { normalizeOrigin, parseAllowedOrigins } from "../middleware/cors";
import { GLOBAL_BROADCAST_HUB_NAME } from "../realtime/post-broadcast-hub";
import { nodeRuntimeEnvReader, type BackendAppEnv, type RuntimeEnvReader } from "../types/bindings";

export interface EventsRouteDeps {
  allowedOrigins?: string[];
  envReader?: Pick<RuntimeEnvReader, "getCorsOrigin">;
  upgradeWebSocket?: (request: Request) => Promise<Response> | Response;
}

const FORWARDED_WS_HEADERS = [
  "upgrade",
  "connection",
  "sec-websocket-key",
  "sec-websocket-version",
  "origin",
] as const;

const createSanitizedUpgradeRequest = (source: Request): Request => {
  const headers = new Headers();
  for (const name of FORWARDED_WS_HEADERS) {
    const value = source.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return new Request(source.url, {
    method: source.method,
    headers,
  });
};

export const createEventsRoutes = (deps: EventsRouteDeps = {}): Hono<BackendAppEnv> => {
  const routes = new Hono<BackendAppEnv>();
  const envReader = deps.envReader ?? nodeRuntimeEnvReader;
  const normalizedOverrides = deps.allowedOrigins
    ?.map(normalizeOrigin)
    .filter((origin): origin is string => origin !== null);

  routes.get("/", async (c) => {
    const incomingOrigin = c.req.header("Origin");
    const normalizedIncoming = incomingOrigin ? normalizeOrigin(incomingOrigin) : null;
    const allowedOrigins =
      normalizedOverrides ?? parseAllowedOrigins(envReader.getCorsOrigin(c.env));

    if (!normalizedIncoming || !allowedOrigins.includes(normalizedIncoming)) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "許可されていないオリジンからの WebSocket 接続です",
      });
    }

    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      throw new AppError({
        statusCode: 426,
        code: "CLIENT_ERROR",
        message: "WebSocket アップグレードヘッダが必要です",
      });
    }

    const sanitizedRequest = createSanitizedUpgradeRequest(c.req.raw);
    if (deps.upgradeWebSocket) {
      return deps.upgradeWebSocket(sanitizedRequest);
    }

    const hubNamespace = c.env?.POST_BROADCAST_HUB;
    if (!hubNamespace) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "POST_BROADCAST_HUB バインディングが設定されていません",
      });
    }

    const stub = hubNamespace.get(hubNamespace.idFromName(GLOBAL_BROADCAST_HUB_NAME));
    return stub.fetch(sanitizedRequest);
  });

  return routes;
};

export const eventsRoutes = createEventsRoutes();

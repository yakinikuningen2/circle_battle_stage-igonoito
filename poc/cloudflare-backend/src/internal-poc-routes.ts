import { createHash, timingSafeEqual } from "node:crypto";
import { createPostInputSchema } from "@logeek/shared";
import { Hono, type MiddlewareHandler } from "hono";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import { parseJsonBody } from "../../../apps/backend/src/utils/parse-json-body";
import { validateInput } from "../../../apps/backend/src/utils/validate-input";
import { createPostOpt, withHyperdriveDbNoSchema } from "./poc-opt-hyperdrive";
import { notifyPostCreatedBestEffort, type PostBroadcastHubBinding } from "./post-broadcast-hub";

export interface InternalPocBindings extends PostBroadcastHubBinding {
  HYPERDRIVE?: Hyperdrive;
  INTERNAL_API_SECRET?: string;
}

const INTERNAL_SECRET_HEADER = "x-internal-secret";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PREFIX = "Bearer ";

const extractInternalToken = (headers: {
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
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
};

/**
 * Service Binding 経由であっても内部 API 認証（X-Internal-Secret）を必須とするミドルウェア。
 * 既存 apps/backend/src/middleware/internal-auth.ts と同一仕様（SHA-256 定数時間比較）。
 */
export const internalPocAuthMiddleware: MiddlewareHandler<{
  Bindings: InternalPocBindings;
}> = async (c, next) => {
  const configuredSecret = c.env.INTERNAL_API_SECRET?.trim();
  if (!configuredSecret) {
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_SERVER_ERROR",
      message: "内部認証の設定が不足しています",
    });
  }

  const providedToken = extractInternalToken({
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const createInternalPocRoutes = (): Hono<{ Bindings: InternalPocBindings }> => {
  const routes = new Hono<{ Bindings: InternalPocBindings }>();

  routes.use("*", internalPocAuthMiddleware);

  routes.post("/api/posts", async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);

    // =========================================================================
    // 【PoC 専用・本番持ち込み禁止】異常系検証用の障害注入フック
    // 内部 API 認証通過後かつ明示的な X-Poc-Fault ヘッダ指定時のみ動作する。
    // =========================================================================
    const faultMode = c.req.header("x-poc-fault")?.trim();
    if (faultMode === "timeout-12s") {
      await sleep(12_000);
      return c.json(
        { error: { code: "INTERNAL_SERVER_ERROR", message: "PoC simulated timeout" } },
        504,
      );
    }
    if (faultMode === "error-503") {
      return c.text("Worker exceeded resource limits (PoC simulated)", 503);
    }

    const hyperdriveUrl = c.env.HYPERDRIVE?.connectionString?.trim();
    if (!hyperdriveUrl) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "HYPERDRIVE バインディングが設定されていません",
      });
    }

    const { value, durationMs, connectionClosed } = await withHyperdriveDbNoSchema(
      hyperdriveUrl,
      (db) => createPostOpt(input, db),
    );

    c.header("X-Poc-Duration-Ms", String(durationMs));
    c.header("X-Poc-Connection-Closed", String(connectionClosed));

    if (faultMode === "db-write-then-500") {
      // 【PoC 専用・本番持ち込み禁止】DB 書き込み成功後に 500 を返す異常系再現
      c.header("X-Poc-Fault-Created-Id", value.id);
      return c.json(
        { error: { code: "INTERNAL_SERVER_ERROR", message: "PoC simulated post-write error" } },
        500,
      );
    }

    if (faultMode === "db-write-then-bad-201") {
      // 【PoC 専用・本番持ち込み禁止】DB 書き込み成功後に不正 JSON 201 を返す異常系再現
      c.header("X-Poc-Fault-Created-Id", value.id);
      return c.text("not-valid-json", 201);
    }

    // DB コミット完了後のみベストエフォート配信（配信失敗しても HTTP 201 応答へ影響させない）
    notifyPostCreatedBestEffort({
      hubNamespace: c.env.POST_BROADCAST_HUB,
      post: value,
      waitUntil: (promise) => {
        c.executionCtx.waitUntil(promise);
      },
    });

    return c.json(value, 201);
  });

  return routes;
};

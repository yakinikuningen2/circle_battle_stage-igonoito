import { Hono, type Context } from "hono";
import { handleError, handleNotFound } from "../../../apps/backend/src/middleware/error-handler";
import { pocAuthMiddleware, type PocAuthBindings } from "./auth";
import { createCrudRoutes } from "./crud-routes";
import { createInternalPocRoutes, type InternalPocBindings } from "./internal-poc-routes";
import { PostBroadcastHub, type PostBroadcastHubBinding } from "./post-broadcast-hub";
import { createRealtimePocRoutes, type RealtimePocBindings } from "./realtime-poc-routes";
import {
  DbConnectionError,
  DbTimeoutError,
  RollbackProbeError,
  SimulatedTransactionError,
} from "./db-errors";
import { checkHyperdriveConnection } from "./db-hyperdrive";
import { checkNeonWsConnection } from "./db-neon-ws";

type AppBindings = Env &
  PocAuthBindings &
  InternalPocBindings &
  RealtimePocBindings &
  PostBroadcastHubBinding & {
    DATABASE_URL?: string;
    HYPERDRIVE?: Hyperdrive;
  };

const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 15_000;

const app = new Hono<{ Bindings: AppBindings }>();

type TimeoutParseResult = { ok: true; value: number | undefined } | { ok: false; message: string };

const parseTimeoutParam = (raw: string | undefined): TimeoutParseResult => {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, value: undefined };
  }
  if (!/^\d+$/.test(raw.trim())) {
    return {
      ok: false,
      message: `timeoutMs は ${MIN_TIMEOUT_MS}〜${MAX_TIMEOUT_MS} の整数で指定してください`,
    };
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
    return {
      ok: false,
      message: `timeoutMs は ${MIN_TIMEOUT_MS}〜${MAX_TIMEOUT_MS} の範囲で指定してください`,
    };
  }
  return { ok: true, value: parsed };
};

const handleDbCheckError = (
  c: Context<{ Bindings: AppBindings }>,
  driverLabel: string,
  error: unknown,
  startedAt: number,
): Response => {
  const durationMs = Date.now() - startedAt;

  if (error instanceof SimulatedTransactionError) {
    return c.json(
      {
        error: {
          code: "SIMULATED_TX_ERROR",
          message: "トランザクション内の異常系テストによりロールバック・接続解放を実行しました",
        },
        connectionClosed: error.connectionClosed,
        durationMs,
      },
      500,
    );
  }

  if (error instanceof DbTimeoutError) {
    console.error(`PoC ${driverLabel} DB check timed out`, {
      connectionClosed: error.connectionClosed,
      durationMs,
    });
    return c.json(
      {
        error: {
          code: "DB_TIMEOUT",
          message: "DB 接続またはクエリがタイムアウトしました",
        },
        connectionClosed: error.connectionClosed,
        durationMs,
      },
      504,
    );
  }

  // 接続文字列・パスワード・トークン・生例外メッセージは一切出力しない
  const errorInfo =
    error instanceof DbConnectionError
      ? {
          name: error.originalName,
          ...(error.pgCode ? { code: error.pgCode } : {}),
          connectionClosed: error.connectionClosed,
        }
      : {
          name: error instanceof Error ? error.name : "UnknownError",
          connectionClosed: false,
        };

  console.error(`PoC ${driverLabel} DB check failed`, {
    ...errorInfo,
    durationMs,
  });

  return c.json(
    {
      error: {
        code: "DB_CONNECTION_ERROR",
        message: `${driverLabel} での DB 接続確認に失敗しました`,
      },
      connectionClosed: errorInfo.connectionClosed,
      durationMs,
    },
    500,
  );
};

// 共通エラーハンドラ: PoC 固有のロールバック検証 / DB タイムアウト / 接続エラーを安全に整形し、
// それ以外の AppError (400/403/404) 等は既存 apps/backend/src/middleware/error-handler.ts へ委譲する
app.onError((err, c) => {
  if (err instanceof RollbackProbeError) {
    return c.json(
      {
        error: {
          code: "SIMULATED_TX_ROLLBACK",
          message: "トランザクション途中の意図的エラーによりロールバックを実行しました",
        },
        rolledBackPostId: err.rolledBackPostId,
        rolledBackTags: err.rolledBackTags,
        connectionClosed: err.connectionClosed,
      },
      409,
    );
  }

  if (err instanceof DbTimeoutError) {
    console.error("PoC CRUD DB operation timed out", {
      path: c.req.path,
      connectionClosed: err.connectionClosed,
    });
    return c.json(
      {
        error: {
          code: "DB_TIMEOUT",
          message: "DB 接続またはクエリがタイムアウトしました",
        },
        connectionClosed: err.connectionClosed,
      },
      504,
    );
  }

  if (err instanceof DbConnectionError) {
    console.error("PoC CRUD DB operation failed", {
      path: c.req.path,
      name: err.originalName,
      ...(err.pgCode ? { code: err.pgCode } : {}),
      connectionClosed: err.connectionClosed,
    });
    return c.json(
      {
        error: {
          code: "DB_CONNECTION_ERROR",
          message: "DB 接続またはクエリ実行に失敗しました",
        },
        connectionClosed: err.connectionClosed,
      },
      500,
    );
  }

  return handleError(err, c);
});

app.get("/health", (c) => {
  return c.json({ ok: true }, 200);
});

// 検証用 DB / CRUD / プローブエンドポイントはすべて POC_API_TOKEN による認証を必須とする
app.use("/poc/db/*", pocAuthMiddleware);
app.use("/poc/crud/*", pocAuthMiddleware);

app.route("/poc/crud", createCrudRoutes());
// PoC-2 Bot Worker から Service Binding 経由で呼び出す内部 API ルート（X-Internal-Secret 必須）
app.route("/poc/internal", createInternalPocRoutes());
// PoC-3 Durable Objects WebSocket Hibernation 検証ルート（/ws, /posts, /demo）
app.route("/poc/realtime", createRealtimePocRoutes());

app.get("/poc/db/neon-ws", async (c) => {
  const startedAt = Date.now();
  const timeout = parseTimeoutParam(c.req.query("timeoutMs"));
  if (!timeout.ok) {
    return c.json(
      {
        error: {
          code: "BAD_REQUEST",
          message: timeout.message,
        },
      },
      400,
    );
  }

  const databaseUrl = c.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    return c.json(
      {
        error: {
          code: "CONFIG_ERROR",
          message: "DATABASE_URL が設定されていません",
        },
        durationMs: Date.now() - startedAt,
      },
      500,
    );
  }

  const simulateTxError = c.req.query("simulate") === "tx-error";

  try {
    const result = await checkNeonWsConnection(databaseUrl, {
      timeoutMs: timeout.value,
      simulateTxError,
    });
    return c.json(result, 200);
  } catch (error: unknown) {
    return handleDbCheckError(c, "Neon WebSocket Pool", error, startedAt);
  }
});

app.get("/poc/db/hyperdrive", async (c) => {
  const startedAt = Date.now();
  const timeout = parseTimeoutParam(c.req.query("timeoutMs"));
  if (!timeout.ok) {
    return c.json(
      {
        error: {
          code: "BAD_REQUEST",
          message: timeout.message,
        },
      },
      400,
    );
  }

  const hyperdriveUrl = c.env.HYPERDRIVE?.connectionString?.trim();
  if (!hyperdriveUrl) {
    return c.json(
      {
        error: {
          code: "CONFIG_ERROR",
          message: "HYPERDRIVE バインディングが設定されていません",
        },
        durationMs: Date.now() - startedAt,
      },
      500,
    );
  }

  const simulateTxError = c.req.query("simulate") === "tx-error";

  try {
    const result = await checkHyperdriveConnection(hyperdriveUrl, {
      timeoutMs: timeout.value,
      simulateTxError,
    });
    return c.json(result, 200);
  } catch (error: unknown) {
    return handleDbCheckError(c, "Hyperdrive + pg.Client", error, startedAt);
  }
});

app.notFound(handleNotFound);

export { PostBroadcastHub };
export default app;

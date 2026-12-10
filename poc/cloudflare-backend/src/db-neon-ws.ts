import { Pool } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";
import { drizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import * as schema from "../../../apps/backend/src/db/schema";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import {
  DbConnectionError,
  DbTimeoutError,
  extractSafeErrorMeta,
  RollbackProbeError,
  SimulatedTransactionError,
} from "./db-errors";

export type NeonWsDatabase = NeonDatabase<typeof schema>;

const DEFAULT_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 2_000;

const closeWithGuard = async (closeFn: () => Promise<void>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const closePromise = closeFn();
    closePromise.catch(() => {});
    await Promise.race([
      closePromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup timeout")), CLEANUP_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

export interface WithNeonWsDbOptions {
  timeoutMs?: number;
}

export interface WithNeonWsDbResult<T> {
  value: T;
  connectionClosed: boolean;
  durationMs: number;
}

/**
 * Cloudflare Workers ではリクエスト間でソケットを共有できないため、
 * リクエストごとに Neon WebSocket Pool を生成し、タイムアウト・例外時を含め
 * 必ず pool.end() を実行して接続を解放する。
 */
export const withNeonWsDb = async <T>(
  connectionString: string,
  handler: (db: NeonWsDatabase) => Promise<T>,
  options: WithNeonWsDbOptions = {},
): Promise<WithNeonWsDbResult<T>> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: timeoutMs,
  });
  pool.on("error", () => {});
  const db = drizzle(pool, { schema });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };

  const handlerPromise = handler(db);
  handlerPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("timeout"));
    }, timeoutMs);
  });

  try {
    const resolved = await Promise.race([handlerPromise, timeoutPromise]);
    outcome = { ok: true, value: resolved };
  } catch (error: unknown) {
    outcome = { ok: false, error };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  const connectionClosed = await closeWithGuard(() => pool.end());
  if (!connectionClosed) {
    console.error("PoC Neon WebSocket pool cleanup did not complete cleanly");
  }

  if (!outcome.ok) {
    if (timedOut) {
      throw new DbTimeoutError(connectionClosed);
    }
    if (outcome.error instanceof AppError) {
      throw outcome.error;
    }
    if (outcome.error instanceof RollbackProbeError) {
      throw new RollbackProbeError({
        rolledBackPostId: outcome.error.rolledBackPostId,
        rolledBackTags: outcome.error.rolledBackTags,
        connectionClosed,
      });
    }
    if (outcome.error instanceof SimulatedTransactionError) {
      throw new SimulatedTransactionError(connectionClosed);
    }
    throw new DbConnectionError({ ...extractSafeErrorMeta(outcome.error), connectionClosed });
  }

  return {
    value: outcome.value,
    connectionClosed,
    durationMs: Date.now() - startedAt,
  };
};

export interface NeonWsConnectionCheckResult {
  ok: true;
  driver: "neon-serverless-ws";
  drizzleVersion: "0.39.3";
  selectOneOk: boolean;
  database: string;
  serverVersion: string;
  transactionVerified: boolean;
  connectionClosed: boolean;
  durationMs: number;
}

export interface CheckNeonWsOptions {
  timeoutMs?: number;
  simulateTxError?: boolean;
}

export const checkNeonWsConnection = async (
  connectionString: string,
  options: CheckNeonWsOptions = {},
): Promise<NeonWsConnectionCheckResult> => {
  const { value, connectionClosed, durationMs } = await withNeonWsDb(
    connectionString,
    async (db) => {
      const selectOneRes = await db.execute(sql`SELECT 1 AS ok`);
      const selectOneRow = selectOneRes.rows[0] as { ok?: number | string } | undefined;
      const selectOneOk = Number(selectOneRow?.ok) === 1;

      const metaRes = await db.execute(
        sql`SELECT current_database() AS database, current_setting('server_version') AS server_version`,
      );
      const metaRow = metaRes.rows[0] as { database?: string; server_version?: string } | undefined;

      const transactionVerified = await db.transaction(async (tx) => {
        const txRes = await tx.execute(sql`SELECT txid_current()::text AS txid`);
        const txRow = txRes.rows[0] as { txid?: string } | undefined;
        if (options.simulateTxError) {
          throw new SimulatedTransactionError();
        }
        return typeof txRow?.txid === "string" && txRow.txid.length > 0;
      });

      return {
        selectOneOk,
        database: metaRow?.database ?? "unknown",
        serverVersion: metaRow?.server_version ?? "unknown",
        transactionVerified,
      };
    },
    { timeoutMs: options.timeoutMs },
  );

  return {
    ok: true,
    driver: "neon-serverless-ws",
    drizzleVersion: "0.39.3",
    ...value,
    connectionClosed,
    durationMs,
  };
};

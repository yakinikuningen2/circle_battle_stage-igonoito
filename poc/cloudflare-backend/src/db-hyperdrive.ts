import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import * as schema from "../../../apps/backend/src/db/schema";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import {
  DbConnectionError,
  DbTimeoutError,
  extractSafeErrorMeta,
  RollbackProbeError,
  SimulatedTransactionError,
} from "./db-errors";

// 既存 apps/backend/src/db/client.ts の Database (= NodePgDatabase<typeof schema>) と完全一致する型
export type HyperdrivePgDatabase = NodePgDatabase<typeof schema>;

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

export interface WithHyperdriveDbOptions {
  timeoutMs?: number;
}

export interface WithHyperdriveDbResult<T> {
  value: T;
  connectionClosed: boolean;
  durationMs: number;
}

/**
 * Cloudflare 公式推奨の Hyperdrive パターンに従い、リクエスト単位で pg.Client を生成する。
 * 1 リクエスト＝最大 1 接続を構造的に保証し、正常時・異常時・タイムアウト時いずれも
 * 必ず client.end() で接続を解放する（オリジン側プーリングは Hyperdrive が管理）。
 */
export const withHyperdriveDb = async <T>(
  connectionString: string,
  handler: (db: HyperdrivePgDatabase) => Promise<T>,
  options: WithHyperdriveDbOptions = {},
): Promise<WithHyperdriveDbResult<T>> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
  });

  // タイムアウト・接続断時に未捕捉の 'error' イベントでクラッシュしないよう受ける
  client.on("error", () => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };

  const workPromise = (async () => {
    await client.connect();
    const db = drizzle(client, { schema });
    return handler(db);
  })();
  workPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("timeout"));
    }, timeoutMs);
  });

  try {
    const resolved = await Promise.race([workPromise, timeoutPromise]);
    outcome = { ok: true, value: resolved };
  } catch (error: unknown) {
    outcome = { ok: false, error };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  const connectionClosed = await closeWithGuard(() => client.end());
  if (!connectionClosed) {
    console.error("PoC Hyperdrive pg.Client cleanup did not complete cleanly");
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

export interface HyperdriveConnectionCheckResult {
  ok: true;
  driver: "hyperdrive-pg-client";
  pgVersion: "8.23.1";
  drizzleVersion: "0.39.3";
  selectOneOk: boolean;
  database: string;
  serverVersion: string;
  transactionVerified: boolean;
  connectionClosed: boolean;
  durationMs: number;
}

export interface CheckHyperdriveOptions {
  timeoutMs?: number;
  simulateTxError?: boolean;
}

export const checkHyperdriveConnection = async (
  connectionString: string,
  options: CheckHyperdriveOptions = {},
): Promise<HyperdriveConnectionCheckResult> => {
  const { value, connectionClosed, durationMs } = await withHyperdriveDb(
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
    driver: "hyperdrive-pg-client",
    pgVersion: "8.23.1",
    drizzleVersion: "0.39.3",
    ...value,
    connectionClosed,
    durationMs,
  };
};

import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { AppError } from "../errors/app-error";
import type { BackendBindings } from "../types/bindings";
import type { Database, DbRunner } from "./client";

const DEFAULT_HYPERDRIVE_TIMEOUT_MS = 10_000;

export interface HyperdrivePgClient {
  connect: () => Promise<unknown>;
  end: () => Promise<void>;
  on: (event: "error", listener: (err: Error) => void) => unknown;
}

export interface HyperdriveDbOptions {
  timeoutMs?: number;
  clientFactory?: (connectionString: string, timeoutMs: number) => HyperdrivePgClient;
  createDrizzle?: (client: HyperdrivePgClient) => Database;
}

const createDefaultHyperdriveClient = (connectionString: string, timeoutMs: number): Client =>
  new Client({
    connectionString,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
  });

/**
 * Cloudflare Hyperdrive（キャッシュ無効前提）経由でリクエスト単位の pg.Client を生成し、
 * 正常完了・connect 失敗・クエリ失敗のいずれでも確実に接続解放する。
 *
 * - 解放時の例外（client.end() 失敗）で元の戻り値や元の例外を上書きしない。
 * - 接続文字列や生例外本文をログ・レスポンスへ出力しない。
 */
export const withHyperdriveDb = async <T>(
  connectionString: string,
  fn: (db: Database) => Promise<T>,
  options: HyperdriveDbOptions = {},
): Promise<T> => {
  const trimmedConnectionString = connectionString.trim();
  if (!trimmedConnectionString) {
    throw new AppError({
      statusCode: 500,
      code: "INTERNAL_SERVER_ERROR",
      message: "HYPERDRIVE の接続設定が不足しています",
    });
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_HYPERDRIVE_TIMEOUT_MS;
  const client = options.clientFactory
    ? options.clientFactory(trimmedConnectionString, timeoutMs)
    : createDefaultHyperdriveClient(trimmedConnectionString, timeoutMs);

  // 非同期ソケットエラーが未処理例外として Worker 実行を中断しないよう安全に受ける
  client.on("error", () => {});

  try {
    await client.connect();
    const db = options.createDrizzle
      ? options.createDrizzle(client)
      : client instanceof Client
        ? drizzle(client)
        : (() => {
            throw new Error("createDrizzle is required when using a custom clientFactory");
          })();
    return await fn(db);
  } finally {
    try {
      await client.end();
    } catch (endError: unknown) {
      // 元の成功結果や元エラーを上書きせず、機密を含まない最小情報のみ記録する
      console.error("Failed to close Hyperdrive pg.Client", {
        name: endError instanceof Error ? endError.name : "UnknownError",
      });
    }
  }
};

export const createHyperdriveDbRunner = (
  connectionString: string,
  options: HyperdriveDbOptions = {},
): DbRunner => {
  return (fn) => withHyperdriveDb(connectionString, fn, options);
};

/**
 * Workers 専用の DB ランナー解決関数。
 * `c.env.HYPERDRIVE` のみを参照し、未設定時にも Node.js の共有 Pool（getDb）へは
 * 決してフォールバックしない。
 */
export const resolveHyperdriveDbRunner = (
  env: BackendBindings | undefined,
  options: HyperdriveDbOptions = {},
): DbRunner => {
  const connectionString = env?.HYPERDRIVE?.connectionString?.trim();
  if (!connectionString) {
    return async () => {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "HYPERDRIVE バインディングが設定されていません",
      });
    };
  }
  return createHyperdriveDbRunner(connectionString, options);
};

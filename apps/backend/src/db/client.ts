import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

/**
 * 既存サービス層は db.query.*（Relational Queries）を使用しないため、
 * Drizzle 初期化時の `{ schema }` 指定を省略し、Node.js・Workers 双方で同一型を共有する。
 */
export type Database = NodePgDatabase;

/**
 * リクエスト単位の DB 接続ライフサイクルを抽象化する実行境界。
 * - Node.js: 既存の共有 Pool（getDb）をそのまま利用する
 * - Cloudflare Workers: Hyperdrive 経由でリクエスト単位の pg.Client を生成・確実に解放する
 */
export type DbRunner = <T>(fn: (db: Database) => Promise<T>) => Promise<T>;

let cachedDb: Database | undefined;
let cachedPool: Pool | undefined;

export const createDbClient = (connectionString: string): { db: Database; pool: Pool } => {
  const pool = new Pool({ connectionString });
  const db = drizzle(pool);
  return { db, pool };
};

export const getDb = (): Database => {
  if (cachedDb) {
    return cachedDb;
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set");
  }

  const { db, pool } = createDbClient(databaseUrl);
  cachedDb = db;
  cachedPool = pool;
  return db;
};

export const runWithNodeDb: DbRunner = async (fn) => {
  const db = getDb();
  return fn(db);
};

export const closeDb = async (): Promise<void> => {
  if (cachedPool) {
    await cachedPool.end();
    cachedPool = undefined;
    cachedDb = undefined;
  }
};

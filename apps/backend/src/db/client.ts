import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;

let cachedDb: Database | undefined;
let cachedPool: Pool | undefined;

export const createDbClient = (connectionString: string): { db: Database; pool: Pool } => {
  const pool = new Pool({ connectionString });
  const db = drizzle(pool, { schema });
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

export const closeDb = async (): Promise<void> => {
  if (cachedPool) {
    await cachedPool.end();
    cachedPool = undefined;
    cachedDb = undefined;
  }
};

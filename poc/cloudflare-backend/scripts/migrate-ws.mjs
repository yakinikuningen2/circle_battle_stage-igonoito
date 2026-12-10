import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-serverless";
import { migrate } from "drizzle-orm/neon-serverless/migrator";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pocDir = path.resolve(__dirname, "..");
const devVarsPath = path.join(pocDir, ".dev.vars");
const migrationsFolder = path.resolve(pocDir, "../../apps/backend/drizzle");

const DEFAULT_EXPECTED_POC_DB = "neondb";
const EXPECTED_TABLES_AFTER = ["post_tags", "posts", "tags"];
const EXPECTED_ENUMS_AFTER = ["post_status"];

const isIdempotencyMode = process.argv.includes("--verify-idempotency");

const loadPocDevVarsOnly = () => {
  // ルート .env や process.env は一切参照せず、poc/cloudflare-backend/.dev.vars のみを読む
  if (!fs.existsSync(devVarsPath)) {
    throw new Error("poc/cloudflare-backend/.dev.vars が存在しません");
  }

  const values = new Map();
  const raw = fs.readFileSync(devVarsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx === -1) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    values.set(key, val);
  }

  const databaseUrl = values.get("DATABASE_URL")?.trim() ?? "";
  if (!databaseUrl) {
    throw new Error("poc/cloudflare-backend/.dev.vars に DATABASE_URL が設定されていません");
  }

  // 誤適用防止ガード: PoC 専用 Neon ホスト名の明示設定を必須とし、未設定・テンプレート値の場合は実行を拒否する
  const expectedHost = values.get("POC_EXPECTED_DB_HOST")?.trim() ?? "";
  if (!expectedHost) {
    throw new Error(
      "誤適用防止ガード: poc/cloudflare-backend/.dev.vars に POC_EXPECTED_DB_HOST が未設定のため実行を拒否しました",
    );
  }
  if (
    !expectedHost.endsWith(".neon.tech") ||
    expectedHost.includes("-pooler.") ||
    expectedHost.startsWith("ep-example-")
  ) {
    throw new Error(
      "誤適用防止ガード: POC_EXPECTED_DB_HOST には PoC 専用 Neon Direct エンドポイントの完全ホスト名を指定してください",
    );
  }

  const expectedDb = values.get("POC_EXPECTED_DB_NAME")?.trim() || DEFAULT_EXPECTED_POC_DB;
  return { databaseUrl, expectedHost, expectedDb };
};

const validateTargetUrl = (rawUrl, expectedHost, expectedDb) => {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL の URL 形式が不正です");
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(`想定外のスキームです: ${parsed.protocol}`);
  }
  if (parsed.hostname !== expectedHost) {
    throw new Error(
      "誤適用防止ガード: DATABASE_URL のホスト名が POC_EXPECTED_DB_HOST と完全一致しません",
    );
  }
  if (parsed.hostname.includes("-pooler.")) {
    throw new Error(
      "誤適用防止ガード: Pooled エンドポイントではなく Direct 接続を使用してください",
    );
  }
  const dbName = parsed.pathname.replace(/^\//, "");
  if (dbName !== expectedDb) {
    throw new Error(`誤適用防止ガード: DB 名が想定値 (${expectedDb}) と一致しません`);
  }

  return {
    host: parsed.hostname,
    database: dbName,
  };
};

const readExpectedMigrationMeta = () => {
  const journalPath = path.join(migrationsFolder, "meta", "_journal.json");
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  return journal.entries.map((entry) => {
    const sqlText = fs.readFileSync(path.join(migrationsFolder, `${entry.tag}.sql`), "utf8");
    const hash = crypto.createHash("sha256").update(sqlText).digest("hex");
    return { tag: entry.tag, when: entry.when, hash };
  });
};

const inspectDbState = async (db) => {
  const metaRes = await db.execute(sql`
    SELECT
      current_database() AS database,
      current_schema() AS current_schema,
      current_setting('search_path') AS search_path
  `);
  const tablesRes = await db.execute(sql`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
    ORDER BY tablename
  `);
  const enumsRes = await db.execute(sql`
    SELECT t.typname AS enum_name
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype = 'e'
    ORDER BY t.typname
  `);
  const migTableExistsRes = await db.execute(sql`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists
  `);
  const migTableExists = Boolean(migTableExistsRes.rows[0]?.exists);
  let migrations = [];
  if (migTableExists) {
    const migRowsRes = await db.execute(sql`
      SELECT id, hash, created_at
      FROM drizzle.__drizzle_migrations
      ORDER BY id
    `);
    migrations = migRowsRes.rows.map((r) => ({
      id: Number(r.id),
      hash: String(r.hash),
      created_at: String(r.created_at),
    }));
  }

  const fkRes = await db.execute(sql`
    SELECT
      c.conname AS name,
      src.relname AS source_table,
      tgt.relname AS target_table,
      c.confdeltype AS delete_action
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_class tgt ON tgt.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public' AND c.contype = 'f'
    ORDER BY c.conname
  `);

  const idxRes = await db.execute(sql`
    SELECT tablename, indexname
    FROM pg_indexes
    WHERE schemaname = 'public'
    ORDER BY tablename, indexname
  `);

  return {
    database: String(metaRes.rows[0]?.database ?? ""),
    currentSchema: String(metaRes.rows[0]?.current_schema ?? ""),
    searchPath: String(metaRes.rows[0]?.search_path ?? ""),
    publicTables: tablesRes.rows.map((r) => String(r.tablename)),
    publicEnums: enumsRes.rows.map((r) => String(r.enum_name)),
    migrationTableExists: migTableExists,
    migrationRows: migrations,
    foreignKeys: fkRes.rows.map((r) => ({
      name: String(r.name),
      sourceTable: String(r.source_table),
      targetTable: String(r.target_table),
      deleteAction: String(r.delete_action), // 'c' = CASCADE
    })),
    indexes: idxRes.rows.map((r) => ({
      table: String(r.tablename),
      name: String(r.indexname),
    })),
  };
};

const arraysEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

const main = async () => {
  const { databaseUrl, expectedHost, expectedDb } = loadPocDevVarsOnly();
  const targetMeta = validateTargetUrl(databaseUrl, expectedHost, expectedDb);
  const expectedEntries = readExpectedMigrationMeta();

  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 15_000 });
  pool.on("error", () => {});
  const db = drizzle(pool);

  try {
    const before = await inspectDbState(db);

    if (before.database !== expectedDb) {
      throw new Error(`接続先 DB 名が一致しません: ${before.database}`);
    }
    const searchPathParts = before.searchPath.split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
    if (!searchPathParts.includes("public")) {
      throw new Error(`search_path に public が含まれません: ${before.searchPath}`);
    }

    if (!isIdempotencyMode) {
      // 初回適用ガード: 想定外の既存テーブル・enum・マイグレーション履歴があれば即中断
      if (before.publicTables.length > 0) {
        throw new Error(
          `中断: public スキーマに既存テーブルが存在します: ${before.publicTables.join(", ")}`,
        );
      }
      if (before.publicEnums.length > 0) {
        throw new Error(
          `中断: public スキーマに既存 enum が存在します: ${before.publicEnums.join(", ")}`,
        );
      }
      if (before.migrationRows.length > 0) {
        throw new Error(
          `中断: drizzle.__drizzle_migrations に既存履歴が ${before.migrationRows.length} 件存在します`,
        );
      }
    } else {
      // 冪等性再実行ガード: 想定された構成であることを確認
      if (!arraysEqual(before.publicTables, EXPECTED_TABLES_AFTER)) {
        throw new Error(
          `中断: 冪等性確認前のテーブル構成が想定外です: ${before.publicTables.join(", ")}`,
        );
      }
      if (!arraysEqual(before.publicEnums, EXPECTED_ENUMS_AFTER)) {
        throw new Error(
          `中断: 冪等性確認前の enum 構成が想定外です: ${before.publicEnums.join(", ")}`,
        );
      }
      if (before.migrationRows.length !== expectedEntries.length) {
        throw new Error(
          `中断: 冪等性確認前の履歴件数が想定外です (${before.migrationRows.length})`,
        );
      }
    }

    const startedAt = Date.now();
    await migrate(db, { migrationsFolder });
    const migrateDurationMs = Date.now() - startedAt;

    const after = await inspectDbState(db);

    const hashMatches =
      after.migrationRows.length === expectedEntries.length &&
      expectedEntries.every(
        (exp, idx) =>
          after.migrationRows[idx]?.hash === exp.hash &&
          after.migrationRows[idx]?.created_at === String(exp.when),
      );

    console.log(
      JSON.stringify(
        {
          mode: isIdempotencyMode ? "idempotency-recheck" : "initial-apply",
          targetVerified: {
            hostExactMatch: true,
            host: targetMeta.host,
            database: targetMeta.database,
          },
          migrationsFolder: "apps/backend/drizzle",
          migrateDurationMs,
          hashAndWhenMatchJournal: hashMatches,
          before,
          after,
        },
        null,
        2,
      ),
    );

    if (!hashMatches) {
      throw new Error("適用後の drizzle.__drizzle_migrations が _journal.json と一致しません");
    }
  } finally {
    await pool.end();
  }
};

main().catch((err) => {
  console.error("WSS migration failed:", err instanceof Error ? err.message : "UnknownError");
  process.exit(1);
});

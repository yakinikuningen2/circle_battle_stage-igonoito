import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Pool } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-serverless";
import { migrate } from "drizzle-orm/neon-serverless/migrator";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_FOLDER = path.resolve(__dirname, "../drizzle");
export const DEFAULT_EXPECTED_DB_NAME = "neondb";

const CONNECTION_TIMEOUT_MS = 15_000;
const CLEANUP_TIMEOUT_MS = 3_000;
const DISALLOWED_SSL_MODES = new Set(["disable", "allow", "prefer"]);
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const NEON_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.neon\.tech$/;

const ALLOWED_TARGET_ENVS = new Set(["staging", "production"]);

export class MigrationGuardError extends Error {
  constructor(message) {
    super(message);
    this.name = "MigrationGuardError";
  }
}

export const parseCliArgs = (argv) => {
  let check = false;
  let confirmProduction = false;
  let envFilePath;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
      continue;
    }
    if (arg === "--confirm-production") {
      confirmProduction = true;
      continue;
    }
    if (arg === "--env-file") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new MigrationGuardError("--env-file にはファイルパスを指定してください");
      }
      envFilePath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--env-file=")) {
      const value = arg.slice("--env-file=".length).trim();
      if (!value) {
        throw new MigrationGuardError("--env-file にはファイルパスを指定してください");
      }
      envFilePath = value;
      continue;
    }
    throw new MigrationGuardError(`未対応のオプションです: ${arg}`);
  }

  return { check, confirmProduction, envFilePath };
};

export const parseEnvFileContent = (rawText) => {
  const result = {};
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (!key) {
      continue;
    }
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
};

/**
 * 暗黙的にルート .env や .dev.vars を読み込まず、
 * 明示指定された --env-file または現在のプロセス環境変数のみから接続設定を取得する。
 */
export const resolveMigrationConfig = ({
  env = process.env,
  envFilePath,
  readFile = (targetPath) => fs.readFileSync(targetPath, "utf8"),
  fileExists = (targetPath) => fs.existsSync(targetPath),
} = {}) => {
  let source = env;
  if (envFilePath !== undefined) {
    const resolvedPath = path.resolve(envFilePath);
    if (!fileExists(resolvedPath)) {
      throw new MigrationGuardError("指定された --env-file が存在しません");
    }
    source = parseEnvFileContent(readFile(resolvedPath));
  }

  const databaseUrl = typeof source.DATABASE_URL === "string" ? source.DATABASE_URL.trim() : "";
  const expectedHost =
    typeof source.MIGRATION_EXPECTED_DB_HOST === "string"
      ? source.MIGRATION_EXPECTED_DB_HOST.trim()
      : "";
  const rawExpectedDbName =
    typeof source.MIGRATION_EXPECTED_DB_NAME === "string"
      ? source.MIGRATION_EXPECTED_DB_NAME.trim()
      : undefined;
  const rawTargetEnv =
    typeof source.MIGRATION_TARGET_ENV === "string"
      ? source.MIGRATION_TARGET_ENV.trim().toLowerCase()
      : undefined;
  const rawProductionHost =
    typeof source.MIGRATION_PRODUCTION_DB_HOST === "string"
      ? source.MIGRATION_PRODUCTION_DB_HOST.trim()
      : undefined;

  if (rawExpectedDbName !== undefined && rawExpectedDbName.length === 0) {
    throw new MigrationGuardError("MIGRATION_EXPECTED_DB_NAME に空文字は指定できません");
  }

  if (
    rawTargetEnv !== undefined &&
    rawTargetEnv.length > 0 &&
    !ALLOWED_TARGET_ENVS.has(rawTargetEnv)
  ) {
    throw new MigrationGuardError(
      "誤適用防止ガード: MIGRATION_TARGET_ENV は staging または production を指定してください",
    );
  }

  return {
    databaseUrl,
    expectedHost,
    expectedDbName: rawExpectedDbName ?? DEFAULT_EXPECTED_DB_NAME,
    targetEnv: rawTargetEnv && rawTargetEnv.length > 0 ? rawTargetEnv : undefined,
    productionHost:
      rawProductionHost && rawProductionHost.length > 0 ? rawProductionHost : undefined,
  };
};

/**
 * 本番適用時の明示確認および非自己申告ガード。
 * - 適用モード（check=false）では MIGRATION_TARGET_ENV（staging / production）の明示指定を必須とする
 * - MIGRATION_TARGET_ENV=production の場合は --confirm-production フラグを必須とする
 * - MIGRATION_PRODUCTION_DB_HOST が設定されている場合、自己申告が staging でも本番ホストへの適用を物理拒否する
 */
export const validateProductionSafety = ({
  check,
  confirmProduction,
  targetEnv,
  productionHost,
  targetMeta,
}) => {
  let normalizedProductionHost;
  if (productionHost !== undefined) {
    normalizedProductionHost = productionHost.toLowerCase();
    if (
      normalizedProductionHost.startsWith("ep-example-") ||
      !NEON_HOST_PATTERN.test(normalizedProductionHost) ||
      normalizedProductionHost.includes("-pooler.")
    ) {
      throw new MigrationGuardError(
        "誤適用防止ガード: MIGRATION_PRODUCTION_DB_HOST には本番 Neon Direct ホスト名を指定してください",
      );
    }
  }

  if (check) {
    return {
      targetEnv: targetEnv ?? "unspecified",
      productionConfirmed: false,
      productionHostGuardActive: normalizedProductionHost !== undefined,
    };
  }

  if (!targetEnv) {
    throw new MigrationGuardError(
      "誤適用防止ガード: マイグレーション適用時は MIGRATION_TARGET_ENV（staging または production）の明示指定が必要です",
    );
  }

  const isTargetProductionHost =
    normalizedProductionHost !== undefined && targetMeta.host === normalizedProductionHost;

  if (isTargetProductionHost && (targetEnv !== "production" || !confirmProduction)) {
    throw new MigrationGuardError(
      "誤適用防止ガード: 本番 DB ホスト（MIGRATION_PRODUCTION_DB_HOST）への適用には MIGRATION_TARGET_ENV=production と --confirm-production の両方が必要です",
    );
  }

  if (targetEnv === "production") {
    if (!confirmProduction) {
      throw new MigrationGuardError(
        "誤適用防止ガード: 本番環境へのマイグレーション適用には --confirm-production フラグの明示が必要です",
      );
    }
    if (normalizedProductionHost !== undefined && targetMeta.host !== normalizedProductionHost) {
      throw new MigrationGuardError(
        "誤適用防止ガード: MIGRATION_TARGET_ENV=production ですが接続先ホストが MIGRATION_PRODUCTION_DB_HOST と一致しません",
      );
    }
  }

  return {
    targetEnv,
    productionConfirmed: targetEnv === "production" && confirmProduction,
    productionHostGuardActive: normalizedProductionHost !== undefined,
  };
};

export const validateMigrationTarget = ({ databaseUrl, expectedHost, expectedDbName }) => {
  if (!databaseUrl) {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL が設定されていません");
  }

  if (!expectedHost) {
    throw new MigrationGuardError(
      "誤適用防止ガード: MIGRATION_EXPECTED_DB_HOST が未設定のため実行を拒否しました",
    );
  }

  const normalizedExpectedHost = expectedHost.toLowerCase();
  if (
    normalizedExpectedHost.startsWith("ep-example-") ||
    !NEON_HOST_PATTERN.test(normalizedExpectedHost)
  ) {
    throw new MigrationGuardError(
      "誤適用防止ガード: MIGRATION_EXPECTED_DB_HOST には Neon Direct エンドポイントの完全ホスト名（*.neon.tech）を指定してください",
    );
  }

  if (normalizedExpectedHost.includes("-pooler.")) {
    throw new MigrationGuardError(
      "誤適用防止ガード: Pooled エンドポイント（-pooler）ではなく Direct 接続ホストを指定してください",
    );
  }

  if (!expectedDbName || /\s/.test(expectedDbName)) {
    throw new MigrationGuardError("誤適用防止ガード: 対象 DB 名の指定が不正です");
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL の URL 形式が不正です");
  }

  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new MigrationGuardError(
      "誤適用防止ガード: DATABASE_URL は postgresql:// または postgres:// スキームのみ許可されています",
    );
  }

  const actualHost = parsed.hostname.toLowerCase();
  if (actualHost.includes("-pooler.")) {
    throw new MigrationGuardError(
      "誤適用防止ガード: DATABASE_URL に Pooled エンドポイント（-pooler）は使用できません。Direct 接続を指定してください",
    );
  }

  if (actualHost !== normalizedExpectedHost) {
    throw new MigrationGuardError(
      "誤適用防止ガード: DATABASE_URL のホスト名が MIGRATION_EXPECTED_DB_HOST と完全一致しません",
    );
  }

  const sslMode = parsed.searchParams.get("sslmode")?.trim().toLowerCase();
  if (sslMode && DISALLOWED_SSL_MODES.has(sslMode)) {
    throw new MigrationGuardError(
      "誤適用防止ガード: sslmode は TLS を無効化しない設定（require 以上、または未指定）にしてください",
    );
  }

  let actualDbName;
  try {
    actualDbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL のデータベース名パスが不正です");
  }

  if (!actualDbName || actualDbName.includes("/")) {
    throw new MigrationGuardError(
      "誤適用防止ガード: DATABASE_URL に有効な DB 名が含まれていません",
    );
  }

  if (actualDbName !== expectedDbName) {
    throw new MigrationGuardError(
      `誤適用防止ガード: DATABASE_URL の DB 名が想定値（${expectedDbName}）と一致しません`,
    );
  }

  return {
    host: actualHost,
    database: actualDbName,
  };
};

export const readLocalMigrations = (migrationsFolder = DEFAULT_MIGRATIONS_FOLDER) => {
  const journalPath = path.join(migrationsFolder, "meta", "_journal.json");
  if (!fs.existsSync(journalPath)) {
    throw new MigrationGuardError("マイグレーションの meta/_journal.json が見つかりません");
  }

  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch {
    throw new MigrationGuardError("meta/_journal.json の JSON パースに失敗しました");
  }

  if (!journal || !Array.isArray(journal.entries) || journal.entries.length === 0) {
    throw new MigrationGuardError(
      "meta/_journal.json に有効なマイグレーションエントリがありません",
    );
  }

  return journal.entries.map((entry, index) => {
    if (
      typeof entry?.idx !== "number" ||
      entry.idx !== index ||
      typeof entry?.tag !== "string" ||
      entry.tag.length === 0 ||
      typeof entry?.when !== "number"
    ) {
      throw new MigrationGuardError(
        `meta/_journal.json のエントリ定義が不正です（index=${index}）`,
      );
    }

    const sqlPath = path.join(migrationsFolder, `${entry.tag}.sql`);
    if (!fs.existsSync(sqlPath)) {
      throw new MigrationGuardError(
        `マイグレーション SQL ファイルが見つかりません: ${entry.tag}.sql`,
      );
    }

    const sqlText = fs.readFileSync(sqlPath, "utf8");
    if (sqlText.includes("\r\n")) {
      throw new MigrationGuardError(
        `マイグレーション SQL ${entry.tag}.sql に CRLF が含まれています。ハッシュ不一致を防ぐため改行コードを LF に統一してください`,
      );
    }
    const hash = crypto.createHash("sha256").update(sqlText).digest("hex");

    return {
      idx: entry.idx,
      tag: entry.tag,
      when: entry.when,
      hash,
    };
  });
};

export const evaluateMigrationState = ({ before, localEntries, targetMeta }) => {
  if (before.database !== targetMeta.database) {
    throw new MigrationGuardError(
      `誤適用防止ガード: 接続先 DB 名が想定値（${targetMeta.database}）と一致しません`,
    );
  }

  const searchPathParts = before.searchPath
    .split(",")
    .map((part) => part.trim().replace(/^"|"$/g, ""));
  if (!searchPathParts.includes("public")) {
    throw new MigrationGuardError(
      `誤適用防止ガード: search_path に public スキーマが含まれていません（${before.searchPath}）`,
    );
  }

  const appliedRows = before.migrationRows;

  if (appliedRows.length === 0) {
    if (before.publicTables.length > 0 || before.publicEnums.length > 0) {
      throw new MigrationGuardError(
        "誤適用防止ガード: マイグレーション履歴が 0 件ですが public スキーマに既存のテーブルまたは enum が存在するため中断しました",
      );
    }
  }

  if (appliedRows.length > localEntries.length) {
    throw new MigrationGuardError(
      `履歴整合性エラー: DB の適用済みマイグレーション件数（${appliedRows.length}）がローカル定義（${localEntries.length}）を上回っています`,
    );
  }

  for (let i = 0; i < appliedRows.length; i += 1) {
    const dbRow = appliedRows[i];
    const local = localEntries[i];
    if (dbRow.hash !== local.hash) {
      throw new MigrationGuardError(
        `履歴整合性エラー: 適用済みマイグレーション ${local.tag} のハッシュが一致しません（改ざんまたは環境間の改行コード差の可能性があります。DB 履歴の直接書き換えは行わず原因を確認してください）`,
      );
    }
    if (String(dbRow.created_at) !== String(local.when)) {
      throw new MigrationGuardError(
        `履歴整合性エラー: 適用済みマイグレーション ${local.tag} の created_at が _journal.json と一致しません`,
      );
    }
  }

  const pendingEntries = localEntries.slice(appliedRows.length);

  return {
    appliedCount: appliedRows.length,
    totalLocalCount: localEntries.length,
    pendingCount: pendingEntries.length,
    pendingTags: pendingEntries.map((entry) => entry.tag),
    historyMatchesJournal: true,
  };
};

export const verifyPostMigrationState = ({ after, localEntries, targetMeta }) => {
  if (after.database !== targetMeta.database) {
    throw new MigrationGuardError("適用後検証エラー: 接続先 DB 名が一致しません");
  }

  if (after.migrationRows.length !== localEntries.length) {
    throw new MigrationGuardError(
      `適用後検証エラー: 履歴件数がローカル定義と一致しません（actual=${after.migrationRows.length}, expected=${localEntries.length}）`,
    );
  }

  for (let i = 0; i < localEntries.length; i += 1) {
    const dbRow = after.migrationRows[i];
    const local = localEntries[i];
    if (dbRow.hash !== local.hash || String(dbRow.created_at) !== String(local.when)) {
      throw new MigrationGuardError(
        `適用後検証エラー: 適用済み履歴 ${local.tag} が _journal.json と一致しません`,
      );
    }
  }

  return true;
};

/**
 * 機密情報（DATABASE_URL・パスワード・生例外メッセージ）を一切露出しない安全なエラー表現へ変換する。
 */
export const formatSafeError = (error) => {
  if (error instanceof MigrationGuardError) {
    return {
      code: "MIGRATION_GUARD_ERROR",
      message: error.message,
    };
  }

  const rawPgCode =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const safePgCode = rawPgCode && SQLSTATE_PATTERN.test(rawPgCode) ? rawPgCode : undefined;

  return {
    code: "MIGRATION_EXECUTION_ERROR",
    name: error instanceof Error ? error.name : "UnknownError",
    ...(safePgCode ? { pgCode: safePgCode } : {}),
    message: "DB 接続またはマイグレーション実行中にエラーが発生しました",
  };
};

const closePoolWithGuard = async (closeFn) => {
  let timer;
  try {
    const closePromise = Promise.resolve(closeFn());
    closePromise.catch(() => {});
    await Promise.race([
      closePromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("pool cleanup timeout")), CLEANUP_TIMEOUT_MS);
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

/**
 * 読み取り専用クエリのみを用いて DB スキーマ・制約・マイグレーション履歴を検査する。
 * --check の非破壊性を保つため、DDL（CREATE SCHEMA/TABLE 等）や書き込みは一切行わない。
 */
export const inspectDbState = async (db) => {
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

  let migrationRows = [];
  if (migTableExists) {
    const migRowsRes = await db.execute(sql`
      SELECT id, hash, created_at
      FROM drizzle.__drizzle_migrations
      ORDER BY id
    `);
    migrationRows = migRowsRes.rows.map((row) => ({
      id: Number(row.id),
      hash: String(row.hash),
      created_at: String(row.created_at),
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

  const checkRes = await db.execute(sql`
    SELECT
      c.conname AS name,
      src.relname AS table_name
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE n.nspname = 'public' AND c.contype = 'c'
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
    publicTables: tablesRes.rows.map((row) => String(row.tablename)),
    publicEnums: enumsRes.rows.map((row) => String(row.enum_name)),
    migrationTableExists: migTableExists,
    migrationRows,
    foreignKeys: fkRes.rows.map((row) => ({
      name: String(row.name),
      sourceTable: String(row.source_table),
      targetTable: String(row.target_table),
      deleteAction: String(row.delete_action),
    })),
    checkConstraints: checkRes.rows.map((row) => ({
      name: String(row.name),
      table: String(row.table_name),
    })),
    indexes: idxRes.rows.map((row) => ({
      table: String(row.tablename),
      name: String(row.indexname),
    })),
  };
};

/**
 * WSS（TCP:443 / @neondatabase/serverless）経由で Drizzle マイグレーションを事前確認または適用する。
 *
 * - 既存の TCP マイグレーション（drizzle-kit migrate）と同一の apps/backend/drizzle/ および
 *   drizzle.__drizzle_migrations 形式を共有する。
 * - ロールバック保証範囲（drizzle-orm/pg-core/dialect.js 確認済み）:
 *   CREATE SCHEMA/TABLE "drizzle"."__drizzle_migrations" はトランザクション外で作成され、
 *   各 SQL ファイル本文と履歴 INSERT はトランザクション内で実行される。
 */
export const runWssMigration = async ({
  check = false,
  confirmProduction = false,
  env = process.env,
  envFilePath,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
  deps = {},
} = {}) => {
  const config = resolveMigrationConfig({ env, envFilePath });
  const targetMeta = validateMigrationTarget(config);
  const envSafety = validateProductionSafety({
    check,
    confirmProduction,
    targetEnv: config.targetEnv,
    productionHost: config.productionHost,
    targetMeta,
  });
  const localEntries = readLocalMigrations(migrationsFolder);

  const createConnection =
    deps.createConnection ??
    ((connectionString) => {
      const pool = new Pool({
        connectionString,
        connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      });
      pool.on("error", () => {});
      const db = drizzle(pool);
      return {
        db,
        close: () => pool.end(),
      };
    });

  const inspect = deps.inspectDbState ?? inspectDbState;
  const runMigrate = deps.migrate ?? ((db, folder) => migrate(db, { migrationsFolder: folder }));

  const connection = createConnection(config.databaseUrl);

  try {
    const before = await inspect(connection.db);
    const plan = evaluateMigrationState({ before, localEntries, targetMeta });

    if (check) {
      return {
        mode: "check",
        dryRunNonDestructive: true,
        targetVerified: {
          hostExactMatch: true,
          directConnection: true,
          host: targetMeta.host,
          database: targetMeta.database,
          targetEnv: envSafety.targetEnv,
          productionHostGuardActive: envSafety.productionHostGuardActive,
        },
        migrationsFolder: "apps/backend/drizzle",
        plan,
        state: before,
      };
    }

    const startedAt = Date.now();
    await runMigrate(connection.db, migrationsFolder);
    const migrateDurationMs = Date.now() - startedAt;

    const after = await inspect(connection.db);
    const hashAndWhenMatchJournal = verifyPostMigrationState({
      after,
      localEntries,
      targetMeta,
    });

    return {
      mode: "apply",
      targetVerified: {
        hostExactMatch: true,
        directConnection: true,
        host: targetMeta.host,
        database: targetMeta.database,
        targetEnv: envSafety.targetEnv,
        productionConfirmed: envSafety.productionConfirmed,
        productionHostGuardActive: envSafety.productionHostGuardActive,
      },
      migrationsFolder: "apps/backend/drizzle",
      migrateDurationMs,
      appliedPreviously: plan.appliedCount,
      newlyAppliedTags: plan.pendingTags,
      hashAndWhenMatchJournal,
      before,
      after,
    };
  } finally {
    const connectionClosed = await closePoolWithGuard(() => connection.close());
    if (!connectionClosed) {
      console.error("WSS migration pool cleanup did not complete cleanly");
    }
  }
};

const isDirectExecution = () => {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
};

if (isDirectExecution()) {
  (async () => {
    const { check, confirmProduction, envFilePath } = parseCliArgs(process.argv.slice(2));
    const result = await runWssMigration({ check, confirmProduction, envFilePath });
    console.log(JSON.stringify(result, null, 2));
  })().catch((error) => {
    console.error("WSS migration failed:", JSON.stringify(formatSafeError(error)));
    process.exit(1);
  });
}

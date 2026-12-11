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
const DEFAULT_NEON_PORT = 5432;
const ALLOWED_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);
const ALLOWED_CHANNEL_BINDINGS = new Set(["require", "prefer", "disable"]);
const ALLOWED_QUERY_PARAMS = new Set(["sslmode", "channel_binding"]);
const SUPPORTED_CLI_OPTIONS = "--check, --confirm-production, --env-file <path>";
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
    throw new MigrationGuardError(
      `未対応の CLI 引数です（引数位置: ${i + 1}）。使用可能なオプション: ${SUPPORTED_CLI_OPTIONS}`,
    );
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
 * - 適用モード（check=false）では Staging・Production いずれも MIGRATION_TARGET_ENV および
 *   MIGRATION_PRODUCTION_DB_HOST の明示指定を必須とする
 * - 読み取り専用の --check モードでは MIGRATION_PRODUCTION_DB_HOST 省略可（指定時は形式検証）
 * - 本番ホストへの適用は MIGRATION_TARGET_ENV=production・ホスト一致・--confirm-production の全条件一致時のみ許可する
 */
export const validateProductionSafety = ({
  check,
  confirmProduction,
  targetEnv,
  productionHost,
  targetMeta,
}) => {
  const trimmedProductionHost =
    typeof productionHost === "string" ? productionHost.trim() : undefined;
  let normalizedProductionHost;
  if (trimmedProductionHost !== undefined && trimmedProductionHost.length > 0) {
    normalizedProductionHost = trimmedProductionHost.toLowerCase();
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

  if (!normalizedProductionHost) {
    throw new MigrationGuardError(
      "誤適用防止ガード: マイグレーション適用時は Staging・Production いずれも MIGRATION_PRODUCTION_DB_HOST の指定が必須です",
    );
  }

  const isTargetProductionHost = targetMeta.host === normalizedProductionHost;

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
    if (!isTargetProductionHost) {
      throw new MigrationGuardError(
        "誤適用防止ガード: MIGRATION_TARGET_ENV=production ですが接続先ホストが MIGRATION_PRODUCTION_DB_HOST と一致しません",
      );
    }
  }

  return {
    targetEnv,
    productionConfirmed: targetEnv === "production" && confirmProduction && isTargetProductionHost,
    productionHostGuardActive: true,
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

  if (parsed.hash) {
    throw new MigrationGuardError(
      "誤適用防止ガード: DATABASE_URL にフラグメント（#...）は指定できません",
    );
  }

  if (parsed.port && parsed.port !== String(DEFAULT_NEON_PORT)) {
    throw new MigrationGuardError(
      `誤適用防止ガード: DATABASE_URL のポートは ${DEFAULT_NEON_PORT}（または省略）のみ許可されています`,
    );
  }

  let decodedUser;
  try {
    decodedUser = decodeURIComponent(parsed.username);
    decodeURIComponent(parsed.password);
  } catch {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL の認証情報エンコードが不正です");
  }

  if (!decodedUser) {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL にユーザー名が含まれていません");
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

  const seenQueryKeys = new Set();
  for (const [rawKey, rawValue] of parsed.searchParams.entries()) {
    const normalizedKey = rawKey.trim().toLowerCase();
    if (!ALLOWED_QUERY_PARAMS.has(normalizedKey)) {
      throw new MigrationGuardError(
        "誤適用防止ガード: DATABASE_URL に接続先やセッション設定を変更し得るクエリパラメータが含まれています（許可: sslmode, channel_binding のみ）",
      );
    }
    if (seenQueryKeys.has(normalizedKey)) {
      throw new MigrationGuardError(
        "誤適用防止ガード: DATABASE_URL に重複したクエリパラメータが含まれています",
      );
    }
    seenQueryKeys.add(normalizedKey);

    const normalizedValue = rawValue.trim().toLowerCase();
    if (normalizedKey === "sslmode" && !ALLOWED_SSL_MODES.has(normalizedValue)) {
      throw new MigrationGuardError(
        "誤適用防止ガード: sslmode は TLS を無効化しない設定（require / verify-ca / verify-full、または未指定）にしてください",
      );
    }
    if (normalizedKey === "channel_binding" && !ALLOWED_CHANNEL_BINDINGS.has(normalizedValue)) {
      throw new MigrationGuardError("誤適用防止ガード: channel_binding の指定値が不正です");
    }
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

/**
 * 検証済みの接続先メタデータ（host / database）と認証情報のみを用いて
 * ドライバーへ渡す構造化 Pool 接続設定を組み立てる。
 * - 生の connectionString はドライバーへ渡さず、クエリパラメータ等による接続先差し替えを構造的に防ぐ
 * - TLS: @neondatabase/serverless は既定の useSecureWebSocket: true（wss:// 標準証明書検証）を使用し、
 *   ここでも ssl: true（rejectUnauthorized: false / no-verify は一切使用しない）を指定する
 * - sslmode / channel_binding: Neon Direct URL 互換のため validateMigrationTarget で安全値のみ許可する
 *   （WSS 接続では wss:// 層で TLS 保護され、内側の PG SCRAM channel_binding はドライバー仕様上未使用）
 */
export const buildVerifiedPoolConfig = ({ databaseUrl, targetMeta }) => {
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL の URL 形式が不正です");
  }

  const parsedHost = parsed.hostname.toLowerCase();
  const parsedDb = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (parsedHost !== targetMeta.host || parsedDb !== targetMeta.database) {
    throw new MigrationGuardError(
      "誤適用防止ガード: 接続設定のホスト名または DB 名が検証済みメタデータと一致しません",
    );
  }

  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!user) {
    throw new MigrationGuardError("誤適用防止ガード: DATABASE_URL にユーザー名が含まれていません");
  }

  return {
    host: targetMeta.host,
    port: DEFAULT_NEON_PORT,
    database: targetMeta.database,
    user,
    password,
    ssl: true,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  };
};

/**
 * Drizzle の meta/<idx>_snapshot.json から、その版の時点で public スキーマに存在するはずのテーブル名を取得する。
 * テーブル改名・削除を正しく反映するため、SQL の CREATE TABLE 累積ではなく版ごとの最終スキーマを参照する。
 * スナップショットの欠落・不正時は検証を省略せずエラーとする。
 */
export const readSnapshotPublicTables = (migrationsFolder, entry) => {
  const snapshotName = `${String(entry.idx).padStart(4, "0")}_snapshot.json`;
  const snapshotPath = path.join(migrationsFolder, "meta", snapshotName);
  if (!fs.existsSync(snapshotPath)) {
    throw new MigrationGuardError(
      `マイグレーションのスナップショットが見つかりません: meta/${snapshotName}（${entry.tag}）`,
    );
  }

  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  } catch {
    throw new MigrationGuardError(
      `スナップショット meta/${snapshotName} の JSON パースに失敗しました（${entry.tag}）`,
    );
  }

  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    snapshot.dialect !== "postgresql" ||
    !snapshot.tables ||
    typeof snapshot.tables !== "object" ||
    Array.isArray(snapshot.tables)
  ) {
    throw new MigrationGuardError(
      `スナップショット meta/${snapshotName} の形式が不正です（${entry.tag}）`,
    );
  }

  const tables = new Set();
  for (const def of Object.values(snapshot.tables)) {
    if (!def || typeof def !== "object" || typeof def.name !== "string" || def.name.length === 0) {
      throw new MigrationGuardError(
        `スナップショット meta/${snapshotName} のテーブル定義が不正です（${entry.tag}）`,
      );
    }
    const schema = typeof def.schema === "string" && def.schema.length > 0 ? def.schema : "public";
    if (schema === "public") {
      tables.add(def.name);
    }
  }

  return Array.from(tables).sort();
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
    const snapshotTables = readSnapshotPublicTables(migrationsFolder, entry);

    return {
      idx: entry.idx,
      tag: entry.tag,
      when: entry.when,
      hash,
      snapshotTables,
    };
  });
};

const getSnapshotTablesOrThrow = (entry) => {
  if (!entry || !Array.isArray(entry.snapshotTables)) {
    throw new MigrationGuardError(
      `スナップショット由来のテーブル定義が取得できないため検証を中断しました（${entry?.tag ?? "unknown"}）`,
    );
  }
  return entry.snapshotTables;
};

export const evaluateMigrationState = ({ before, localEntries, targetMeta }) => {
  if (before.database !== targetMeta.database) {
    throw new MigrationGuardError(
      `誤適用防止ガード: 接続先 DB 名が想定値（${targetMeta.database}）と一致しません`,
    );
  }

  if (before.currentSchema !== "public") {
    throw new MigrationGuardError(
      `誤適用防止ガード: 現在の作成先スキーマ（current_schema）が public ではありません（actual=${before.currentSchema || "(empty)"}, search_path=${before.searchPath}）。ロールと同名のスキーマが存在する場合、新規テーブルが public 外に作成されるため中断しました`,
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

  if (appliedRows.length > 0) {
    // DB に適用済みの最後の版のスナップショットを基準とする（改名・削除後の旧名を要求しない）
    const appliedExpectedTables = getSnapshotTablesOrThrow(localEntries[appliedRows.length - 1]);
    const actualPublicTableSet = new Set(before.publicTables ?? []);
    const missingAppliedTables = appliedExpectedTables.filter(
      (tableName) => !actualPublicTableSet.has(tableName),
    );
    if (missingAppliedTables.length > 0) {
      throw new MigrationGuardError(
        `履歴整合性エラー: マイグレーション履歴は適用済みですが public スキーマに必要なテーブルが存在しません（missing=${missingAppliedTables.join(", ")}）`,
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

  if (after.currentSchema !== "public") {
    throw new MigrationGuardError(
      `適用後検証エラー: 現在のスキーマ（current_schema）が public ではありません（actual=${after.currentSchema || "(empty)"}）`,
    );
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

  // 今回適用した最後の版のスナップショットを基準とする
  const expectedPublicTables = getSnapshotTablesOrThrow(localEntries[localEntries.length - 1]);
  const actualPublicTableSet = new Set(after.publicTables ?? []);
  const missingPublicTables = expectedPublicTables.filter(
    (tableName) => !actualPublicTableSet.has(tableName),
  );

  if (missingPublicTables.length > 0) {
    throw new MigrationGuardError(
      `適用後検証エラー: マイグレーション履歴は一致していますが public スキーマに必要なテーブルが存在しません（missing=${missingPublicTables.join(", ")}）`,
    );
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
  const verifiedPoolConfig = buildVerifiedPoolConfig({
    databaseUrl: config.databaseUrl,
    targetMeta,
  });

  const createConnection =
    deps.createConnection ??
    ((poolConfig) => {
      const pool = new Pool(poolConfig);
      pool.on("error", () => {});
      const db = drizzle(pool);
      return {
        db,
        close: () => pool.end(),
      };
    });

  const inspect = deps.inspectDbState ?? inspectDbState;
  const runMigrate = deps.migrate ?? ((db, folder) => migrate(db, { migrationsFolder: folder }));

  const connection = createConnection(verifiedPoolConfig);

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

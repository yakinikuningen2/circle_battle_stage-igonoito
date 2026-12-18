import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "@neondatabase/serverless";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it, vi } from "vitest";
import {
  buildVerifiedPoolConfig,
  DEFAULT_EXPECTED_DB_NAME,
  DEFAULT_MIGRATIONS_FOLDER,
  evaluateMigrationState,
  formatSafeError,
  MigrationGuardError,
  parseCliArgs,
  parseEnvFileContent,
  readLocalMigrations,
  resolveMigrationConfig,
  runWssMigration,
  validateMigrationTarget,
  validateProductionSafety,
  verifyPostMigrationState,
} from "./migrate-ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATE_SCRIPT_PATH = path.resolve(__dirname, "./migrate-ws.mjs");

const VALID_HOST = "ep-staging-real-123456.ap-southeast-1.aws.neon.tech";
const PROD_HOST = "ep-prod-real-987654.ap-southeast-1.aws.neon.tech";
const SECRET_PASS = "super-secret-neon-password-xyz";
const VALID_URL = `postgresql://neondb_owner:${SECRET_PASS}@${VALID_HOST}/neondb?sslmode=require`;
const PROD_URL = `postgresql://neondb_owner:${SECRET_PASS}@${PROD_HOST}/neondb?sslmode=require`;

describe("migrate-ws CLI 引数・環境変数解決", () => {
  it("--check・--confirm-production・--env-file を正しく解釈し、未知のオプション・値欠落を拒否する", () => {
    expect(parseCliArgs([])).toEqual({
      check: false,
      confirmProduction: false,
      envFilePath: undefined,
    });
    expect(parseCliArgs(["--check"])).toEqual({
      check: true,
      confirmProduction: false,
      envFilePath: undefined,
    });
    expect(parseCliArgs(["--confirm-production"])).toEqual({
      check: false,
      confirmProduction: true,
      envFilePath: undefined,
    });
    expect(parseCliArgs(["--check", "--env-file", "./staging.vars"])).toEqual({
      check: true,
      confirmProduction: false,
      envFilePath: "./staging.vars",
    });
    expect(parseCliArgs(["--env-file=./staging.vars"])).toEqual({
      check: false,
      confirmProduction: false,
      envFilePath: "./staging.vars",
    });

    expect(() => parseCliArgs(["--unknown"])).toThrow(MigrationGuardError);
    expect(() => parseCliArgs(["--env-file"])).toThrow(MigrationGuardError);
    expect(() => parseCliArgs(["--env-file", "--check"])).toThrow(MigrationGuardError);
    expect(() => parseCliArgs(["--env-file="])).toThrow(MigrationGuardError);
  });

  it("不明な CLI 引数に URL やパスワードが含まれてもエラーや標準出力・標準エラーへ値を露出しない", () => {
    const dummyPassword = "dummy-cli-secret-password-98765";
    const dummyUrlArg = `postgresql://neondb_owner:${dummyPassword}@${PROD_HOST}/neondb?sslmode=require`;

    let caught;
    try {
      parseCliArgs(["--check", dummyUrlArg]);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationGuardError);
    expect(caught.message).toContain("引数位置: 2");
    expect(caught.message).toContain("--check");
    expect(caught.message).toContain("--confirm-production");
    expect(caught.message).toContain("--env-file");
    expect(caught.message).not.toContain(dummyPassword);
    expect(caught.message).not.toContain(PROD_HOST);
    expect(caught.message).not.toContain("postgresql://");

    const proc = spawnSync(process.execPath, [MIGRATE_SCRIPT_PATH, "--check", dummyUrlArg], {
      encoding: "utf8",
    });

    expect(proc.status).not.toBe(0);
    const combinedOutput = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
    expect(proc.stderr).toContain("MIGRATION_GUARD_ERROR");
    expect(proc.stderr).toContain("引数位置: 2");
    expect(proc.stderr).toContain("--env-file");
    expect(combinedOutput).not.toContain(dummyPassword);
    expect(combinedOutput).not.toContain(PROD_HOST);
    expect(combinedOutput).not.toContain("postgresql://");
  });

  it("parseEnvFileContent はコメント・空行・前後引用符を処理し、最初の = で分割する", () => {
    const parsed = parseEnvFileContent(`
      # comment
      DATABASE_URL="postgresql://u:p==@host/neondb?sslmode=require"
      MIGRATION_EXPECTED_DB_HOST='ep-test-1.ap-southeast-1.aws.neon.tech'
      MIGRATION_EXPECTED_DB_NAME=neondb
    `);
    expect(parsed).toEqual({
      DATABASE_URL: "postgresql://u:p==@host/neondb?sslmode=require",
      MIGRATION_EXPECTED_DB_HOST: "ep-test-1.ap-southeast-1.aws.neon.tech",
      MIGRATION_EXPECTED_DB_NAME: "neondb",
    });
  });

  it("--env-file 指定時は指定ファイルのみを読み、process.env と混在させない", () => {
    const config = resolveMigrationConfig({
      env: {
        DATABASE_URL: "postgresql://prod:prod@ep-prod.ap-southeast-1.aws.neon.tech/neondb",
        MIGRATION_EXPECTED_DB_HOST: "ep-prod.ap-southeast-1.aws.neon.tech",
      },
      envFilePath: "./staging.vars",
      fileExists: () => true,
      readFile: () => `DATABASE_URL=${VALID_URL}\nMIGRATION_EXPECTED_DB_HOST=${VALID_HOST}\n`,
    });

    expect(config).toEqual({
      databaseUrl: VALID_URL,
      expectedHost: VALID_HOST,
      expectedDbName: DEFAULT_EXPECTED_DB_NAME,
      targetEnv: undefined,
      productionHost: undefined,
    });
  });

  it("存在しない --env-file や空の MIGRATION_EXPECTED_DB_NAME を拒否する", () => {
    expect(() =>
      resolveMigrationConfig({
        envFilePath: "./missing.vars",
        fileExists: () => false,
      }),
    ).toThrow(MigrationGuardError);

    expect(() =>
      resolveMigrationConfig({
        env: {
          DATABASE_URL: VALID_URL,
          MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
          MIGRATION_EXPECTED_DB_NAME: "   ",
        },
      }),
    ).toThrow(MigrationGuardError);
  });
});

describe("migrate-ws 接続先誤認防止ガード（validateMigrationTarget）", () => {
  it("完全一致する Neon Direct URL のみ許可し、非機密メタデータと検証済み Pool 接続設定を組み立てる", () => {
    const urlWithChannelBinding = `${VALID_URL}&channel_binding=require`;
    const meta = validateMigrationTarget({
      databaseUrl: urlWithChannelBinding,
      expectedHost: VALID_HOST,
      expectedDbName: "neondb",
    });

    expect(meta).toEqual({
      host: VALID_HOST,
      database: "neondb",
    });
    expect(JSON.stringify(meta)).not.toContain(SECRET_PASS);
    expect(JSON.stringify(meta)).not.toContain("neondb_owner");

    const poolConfig = buildVerifiedPoolConfig({
      databaseUrl: urlWithChannelBinding,
      targetMeta: meta,
    });
    expect(poolConfig).toEqual({
      host: VALID_HOST,
      port: 5432,
      database: "neondb",
      user: "neondb_owner",
      password: SECRET_PASS,
      ssl: true,
      connectionTimeoutMillis: 15_000,
    });
    expect("connectionString" in poolConfig).toBe(false);

    // クラウドへ接続せず、ドライバーへ渡されるホスト・DB 名が検証結果と一致することを確認
    const pool = new Pool(poolConfig);
    expect(pool.options.host).toBe(VALID_HOST);
    expect(pool.options.database).toBe("neondb");
    expect(pool.options.port).toBe(5432);
    expect(pool.options.connectionString).toBeUndefined();
  });

  it.each([
    [
      "DATABASE_URL 未設定",
      { databaseUrl: "", expectedHost: VALID_HOST, expectedDbName: "neondb" },
    ],
    [
      "MIGRATION_EXPECTED_DB_HOST 未設定",
      { databaseUrl: VALID_URL, expectedHost: "", expectedDbName: "neondb" },
    ],
    [
      "テンプレートホスト名（ep-example-）",
      {
        databaseUrl:
          "postgresql://u:p@ep-example-123456.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedHost: "ep-example-123456.ap-southeast-1.aws.neon.tech",
        expectedDbName: "neondb",
      },
    ],
    [
      "プレースホルダ文字を含むホスト名",
      {
        databaseUrl: VALID_URL,
        expectedHost: "<YOUR_NEON_HOST>.neon.tech",
        expectedDbName: "neondb",
      },
    ],
    [
      "非 Neon ホスト名",
      {
        databaseUrl: "postgresql://u:p@localhost:5432/neondb",
        expectedHost: "localhost",
        expectedDbName: "neondb",
      },
    ],
    [
      "Pooled エンドポイント（-pooler.）",
      {
        databaseUrl:
          "postgresql://u:p@ep-staging-real-123456-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedHost: "ep-staging-real-123456-pooler.ap-southeast-1.aws.neon.tech",
        expectedDbName: "neondb",
      },
    ],
    [
      "ホスト名不一致（別プロジェクト誤接続）",
      {
        databaseUrl:
          "postgresql://u:p@ep-production-999999.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "DB 名不一致",
      {
        databaseUrl: `postgresql://u:p@${VALID_HOST}/otherdb?sslmode=require`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "sslmode=disable（TLS 無効化）",
      {
        databaseUrl: `postgresql://u:p@${VALID_HOST}/neondb?sslmode=disable`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "不正スキーム（https://）",
      {
        databaseUrl: `https://${VALID_HOST}/neondb`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "クエリによる host 上書き（?host=...）",
      {
        databaseUrl: `${VALID_URL}&host=${PROD_HOST}`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "クエリによる hostaddr 指定（?hostaddr=...）",
      {
        databaseUrl: `${VALID_URL}&hostaddr=127.0.0.1`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "クエリによる dbname 上書き（?dbname=...）",
      {
        databaseUrl: `${VALID_URL}&dbname=otherdb`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "クエリによる database 上書き（?database=...）",
      {
        databaseUrl: `${VALID_URL}&database=otherdb`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "クエリによる options 指定（?options=endpoint=...）",
      {
        databaseUrl: `${VALID_URL}&options=endpoint%3Dep-prod-real-987654`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "クエリによる ssl 無効化（?ssl=false）",
      {
        databaseUrl: `${VALID_URL}&ssl=false`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "sslmode の重複指定（?sslmode=require&sslmode=disable）",
      {
        databaseUrl: `${VALID_URL}&sslmode=disable`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "sslmode=no-verify",
      {
        databaseUrl: `postgresql://u:p@${VALID_HOST}/neondb?sslmode=no-verify`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "5432 以外のポート指定",
      {
        databaseUrl: `postgresql://u:p@${VALID_HOST}:5433/neondb?sslmode=require`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "URL フラグメント（#...）の混入",
      {
        databaseUrl: `${VALID_URL}#fragment`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
    [
      "ユーザー名欠落",
      {
        databaseUrl: `postgresql://${VALID_HOST}/neondb?sslmode=require`,
        expectedHost: VALID_HOST,
        expectedDbName: "neondb",
      },
    ],
  ])("不正な接続先設定（%s）を拒否し、機密情報をエラーへ含めない", (_label, input) => {
    let caught;
    try {
      validateMigrationTarget(input);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationGuardError);
    expect(caught.message).not.toContain(SECRET_PASS);
  });
});

describe("migrate-ws ローカル定義・既存 TCP マイグレーションとの互換性", () => {
  it("apps/backend/drizzle の全 SQL ファイルが LF 統一されており、drizzle-orm のハッシュ・when と完全一致する", () => {
    const local = readLocalMigrations(DEFAULT_MIGRATIONS_FOLDER);
    const drizzleFiles = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER });

    expect(local.map((entry) => entry.tag)).toEqual([
      "0000_sad_joystick",
      "0001_add_post_idempotency_keys",
      "0002_add_post_tags_source",
      "0003_add_authors",
      "0004_shorten_author_display_name",
      "0005_update_author_display_and_x_username_lengths",
      "0006_development_activity",
      "0007_gacha_only",
      "0008_add_post_team_attribution",
    ]);
    expect(local[0].snapshotTables).toEqual(["post_tags", "posts", "tags"]);
    expect(local[1].snapshotTables).toEqual([
      "post_idempotency_keys",
      "post_tags",
      "posts",
      "tags",
    ]);
    expect(local[2].snapshotTables).toEqual([
      "post_idempotency_keys",
      "post_tags",
      "posts",
      "tags",
    ]);
    expect(local[3].snapshotTables).toEqual([
      "authors",
      "post_idempotency_keys",
      "post_tags",
      "posts",
      "tags",
    ]);
    expect(local[4].snapshotTables).toEqual([
      "authors",
      "post_idempotency_keys",
      "post_tags",
      "posts",
      "tags",
    ]);
    expect(local[6].snapshotTables).toEqual([
      "activity_access",
      "authors",
      "contest_entries",
      "contest_votes",
      "gacha_players",
      "post_idempotency_keys",
      "post_tags",
      "posts",
      "tags",
    ]);
    expect(local[7].snapshotTables).toEqual([
      "authors",
      "gacha_players",
      "post_idempotency_keys",
      "post_tags",
      "posts",
      "tags",
    ]);
    expect(local).toHaveLength(drizzleFiles.length);

    for (let i = 0; i < local.length; i += 1) {
      const sqlBytes = fs.readFileSync(path.join(DEFAULT_MIGRATIONS_FOLDER, `${local[i].tag}.sql`));
      expect(sqlBytes.includes(13)).toBe(false);
      expect(local[i].hash).toMatch(/^[0-9a-f]{64}$/);
      expect(local[i].hash).toBe(drizzleFiles[i].hash);
      expect(local[i].when).toBe(drizzleFiles[i].folderMillis);
    }
  });

  it("CRLF を含む SQL ファイルは改行コード不一致リスク防止のため拒否する", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "logeek-mig-crlf-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "meta"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "meta", "_journal.json"),
        JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: [{ idx: 0, version: "7", when: 1000, tag: "0000_crlf", breakpoints: true }],
        }),
        "utf8",
      );
      fs.writeFileSync(path.join(tmpDir, "0000_crlf.sql"), "SELECT 1;\r\n", "utf8");

      expect(() => readLocalMigrations(tmpDir)).toThrow(MigrationGuardError);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("migrate-ws 本番適用時の明示確認・非自己申告ガード（validateProductionSafety）", () => {
  const stagingMeta = { host: VALID_HOST, database: "neondb" };
  const prodMeta = { host: PROD_HOST, database: "neondb" };

  it("適用モードでは MIGRATION_TARGET_ENV 未指定を拒否する", () => {
    expect(() =>
      validateProductionSafety({
        check: false,
        confirmProduction: false,
        targetEnv: undefined,
        productionHost: PROD_HOST,
        targetMeta: stagingMeta,
      }),
    ).toThrow(MigrationGuardError);
  });

  it("本番環境への適用は --confirm-production なしを拒否し、両条件一致時のみ許可する", () => {
    expect(() =>
      validateProductionSafety({
        check: false,
        confirmProduction: false,
        targetEnv: "production",
        productionHost: PROD_HOST,
        targetMeta: prodMeta,
      }),
    ).toThrow(MigrationGuardError);

    expect(
      validateProductionSafety({
        check: false,
        confirmProduction: true,
        targetEnv: "production",
        productionHost: PROD_HOST,
        targetMeta: prodMeta,
      }),
    ).toEqual({
      targetEnv: "production",
      productionConfirmed: true,
      productionHostGuardActive: true,
    });
  });

  it("自己申告が staging でも接続先が MIGRATION_PRODUCTION_DB_HOST と一致すれば物理拒否する", () => {
    expect(() =>
      validateProductionSafety({
        check: false,
        confirmProduction: false,
        targetEnv: "staging",
        productionHost: PROD_HOST,
        targetMeta: prodMeta,
      }),
    ).toThrow(MigrationGuardError);

    // 逆に production 指定時に本番ホスト以外へ接続しようとした場合も拒否する
    expect(() =>
      validateProductionSafety({
        check: false,
        confirmProduction: true,
        targetEnv: "production",
        productionHost: PROD_HOST,
        targetMeta: stagingMeta,
      }),
    ).toThrow(MigrationGuardError);
  });

  it("適用モードでは Staging・Production ともに MIGRATION_PRODUCTION_DB_HOST 未設定・空文字を拒否する", () => {
    for (const targetEnv of ["staging", "production"]) {
      for (const productionHost of [undefined, "", "   "]) {
        expect(() =>
          validateProductionSafety({
            check: false,
            confirmProduction: targetEnv === "production",
            targetEnv,
            productionHost,
            targetMeta: targetEnv === "production" ? prodMeta : stagingMeta,
          }),
        ).toThrow(MigrationGuardError);
      }
    }
  });

  it("--check（非破壊）では MIGRATION_PRODUCTION_DB_HOST 省略時・本番ホスト対象時でも事前確認できる", () => {
    expect(
      validateProductionSafety({
        check: true,
        confirmProduction: false,
        targetEnv: undefined,
        productionHost: PROD_HOST,
        targetMeta: prodMeta,
      }),
    ).toEqual({
      targetEnv: "unspecified",
      productionConfirmed: false,
      productionHostGuardActive: true,
    });

    expect(
      validateProductionSafety({
        check: true,
        confirmProduction: false,
        targetEnv: "staging",
        productionHost: undefined,
        targetMeta: stagingMeta,
      }),
    ).toEqual({
      targetEnv: "staging",
      productionConfirmed: false,
      productionHostGuardActive: false,
    });
  });
});

describe("migrate-ws 適用履歴整合性・--check 非破壊性・機密非露出", () => {
  const localEntries = readLocalMigrations(DEFAULT_MIGRATIONS_FOLDER);
  const targetMeta = { host: VALID_HOST, database: "neondb" };

  const makeEmptyState = () => ({
    database: "neondb",
    currentSchema: "public",
    searchPath: '"$user", public',
    publicTables: [],
    publicEnums: [],
    migrationTableExists: false,
    migrationRows: [],
    foreignKeys: [],
    checkConstraints: [],
    indexes: [],
  });

  const makeAppliedState = (count) => ({
    database: "neondb",
    currentSchema: "public",
    searchPath: '"$user", public',
    publicTables:
      count >= 8
        ? ["authors", "gacha_players", "post_idempotency_keys", "post_tags", "posts", "tags"]
        : count >= 7
          ? [
              "activity_access",
              "authors",
              "contest_entries",
              "contest_votes",
              "gacha_players",
              "post_idempotency_keys",
              "post_tags",
              "posts",
              "tags",
            ]
          : count >= 4
            ? ["authors", "post_idempotency_keys", "post_tags", "posts", "tags"]
            : count >= 2
              ? ["post_idempotency_keys", "post_tags", "posts", "tags"]
              : ["post_tags", "posts", "tags"],
    publicEnums: ["post_status"],
    migrationTableExists: true,
    migrationRows: localEntries.slice(0, count).map((entry, idx) => ({
      id: idx + 1,
      hash: entry.hash,
      created_at: String(entry.when),
    })),
    foreignKeys: [],
    checkConstraints: [],
    indexes: [],
  });

  it("初回空 DB・部分適用（0000 のみ）・全適用済み（0000〜0008）の pending 判定が正確である", () => {
    const emptyPlan = evaluateMigrationState({
      before: makeEmptyState(),
      localEntries,
      targetMeta,
    });
    expect(emptyPlan).toEqual({
      appliedCount: 0,
      totalLocalCount: 9,
      pendingCount: 9,
      pendingTags: [
        "0000_sad_joystick",
        "0001_add_post_idempotency_keys",
        "0002_add_post_tags_source",
        "0003_add_authors",
        "0004_shorten_author_display_name",
        "0005_update_author_display_and_x_username_lengths",
        "0006_development_activity",
        "0007_gacha_only",
        "0008_add_post_team_attribution",
      ],
      historyMatchesJournal: true,
    });

    const partialPlan = evaluateMigrationState({
      before: makeAppliedState(1),
      localEntries,
      targetMeta,
    });
    expect(partialPlan).toEqual({
      appliedCount: 1,
      totalLocalCount: 9,
      pendingCount: 8,
      pendingTags: [
        "0001_add_post_idempotency_keys",
        "0002_add_post_tags_source",
        "0003_add_authors",
        "0004_shorten_author_display_name",
        "0005_update_author_display_and_x_username_lengths",
        "0006_development_activity",
        "0007_gacha_only",
        "0008_add_post_team_attribution",
      ],
      historyMatchesJournal: true,
    });

    const beforeTeamMigration = evaluateMigrationState({
      before: makeAppliedState(8),
      localEntries,
      targetMeta,
    });
    expect(beforeTeamMigration).toEqual({
      appliedCount: 8,
      totalLocalCount: 9,
      pendingCount: 1,
      pendingTags: ["0008_add_post_team_attribution"],
      historyMatchesJournal: true,
    });

    const fullPlan = evaluateMigrationState({
      before: makeAppliedState(9),
      localEntries,
      targetMeta,
    });
    expect(fullPlan).toEqual({
      appliedCount: 9,
      totalLocalCount: 9,
      pendingCount: 0,
      pendingTags: [],
      historyMatchesJournal: true,
    });
  });

  it("管理外既存テーブル・履歴過多・ハッシュ改ざん・created_at 不一致・DB 名/search_path 不正を拒否する", () => {
    expect(() =>
      evaluateMigrationState({
        before: { ...makeEmptyState(), publicTables: ["legacy_table"] },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    expect(() =>
      evaluateMigrationState({
        before: {
          ...makeAppliedState(3),
          migrationRows: [
            ...makeAppliedState(3).migrationRows,
            { id: 4, hash: "0".repeat(64), created_at: "9999999999999" },
          ],
        },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    expect(() =>
      evaluateMigrationState({
        before: {
          ...makeAppliedState(1),
          migrationRows: [
            {
              id: 1,
              hash: "f".repeat(64),
              created_at: String(localEntries[0].when),
            },
          ],
        },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    expect(() =>
      evaluateMigrationState({
        before: {
          ...makeAppliedState(1),
          migrationRows: [{ id: 1, hash: localEntries[0].hash, created_at: "123456" }],
        },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    expect(() =>
      evaluateMigrationState({
        before: { ...makeEmptyState(), database: "otherdb" },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    expect(() =>
      evaluateMigrationState({
        before: { ...makeEmptyState(), searchPath: "private_only" },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    // search_path に public を含んでいても、ロール同名スキーマが優先され currentSchema !== "public" なら DDL 前に拒否する
    expect(() =>
      evaluateMigrationState({
        before: {
          ...makeAppliedState(1),
          searchPath: '"$user", public',
          currentSchema: "neondb_owner",
        },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    // 0001 適用済みなのに public.post_idempotency_keys が欠けている場合は事前検証でも検知する
    expect(() =>
      evaluateMigrationState({
        before: { ...makeAppliedState(2), publicTables: ["post_tags", "posts", "tags"] },
        localEntries,
        targetMeta,
      }),
    ).toThrow(/post_idempotency_keys/);
  });

  it("適用後検証（verifyPostMigrationState）は履歴不足・currentSchema 不一致・public.post_idempotency_keys 欠落を検知する", () => {
    expect(
      verifyPostMigrationState({
        after: makeAppliedState(9),
        localEntries,
        targetMeta,
      }),
    ).toBe(true);

    expect(() =>
      verifyPostMigrationState({
        after: makeAppliedState(6),
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    // 履歴だけ全件一致していても public.post_idempotency_keys が存在しなければ失敗とする
    expect(() =>
      verifyPostMigrationState({
        after: {
          ...makeAppliedState(9),
          publicTables: makeAppliedState(9).publicTables.filter(
            (name) => name !== "post_idempotency_keys",
          ),
        },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);

    // currentSchema が public 以外になっていた場合も失敗とする
    expect(() =>
      verifyPostMigrationState({
        after: {
          ...makeAppliedState(9),
          currentSchema: "neondb_owner",
        },
        localEntries,
        targetMeta,
      }),
    ).toThrow(MigrationGuardError);
  });

  it("--check モードは migrate() を一切呼ばず（非破壊）、接続解放を行い、機密情報を出力に含めない", async () => {
    const closeSpy = vi.fn(async () => {});
    const migrateSpy = vi.fn(async () => {
      throw new Error("migrate must not be called in --check mode");
    });
    const inspectSpy = vi.fn(async () => makeAppliedState(1));

    const result = await runWssMigration({
      check: true,
      env: {
        DATABASE_URL: VALID_URL,
        MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
      },
      deps: {
        createConnection: () => ({ db: {}, close: closeSpy }),
        inspectDbState: inspectSpy,
        migrate: migrateSpy,
      },
    });

    expect(result.mode).toBe("check");
    expect(result.dryRunNonDestructive).toBe(true);
    expect(result.plan.pendingTags).toEqual([
      "0001_add_post_idempotency_keys",
      "0002_add_post_tags_source",
      "0003_add_authors",
      "0004_shorten_author_display_name",
      "0005_update_author_display_and_x_username_lengths",
      "0006_development_activity",
      "0007_gacha_only",
      "0008_add_post_team_attribution",
    ]);
    expect(migrateSpy).not.toHaveBeenCalled();
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(SECRET_PASS);
    expect(serialized).not.toContain("neondb_owner");
  });

  it("適用モードは事前検査 → migrate() → 事後ハッシュ照合を実行し、異常時も必ず接続解放する", async () => {
    const closeSpy = vi.fn(async () => {});
    let applied = false;
    const inspectSpy = vi.fn(async () => (applied ? makeAppliedState(9) : makeEmptyState()));
    const migrateSpy = vi.fn(async () => {
      applied = true;
    });

    const createConnectionSpy = vi.fn(() => ({ db: {}, close: closeSpy }));

    const result = await runWssMigration({
      check: false,
      env: {
        DATABASE_URL: VALID_URL,
        MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
        MIGRATION_TARGET_ENV: "staging",
        MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
      },
      deps: {
        createConnection: createConnectionSpy,
        inspectDbState: inspectSpy,
        migrate: migrateSpy,
      },
    });

    expect(result.mode).toBe("apply");
    expect(result.targetVerified.targetEnv).toBe("staging");
    expect(result.targetVerified.productionHostGuardActive).toBe(true);
    expect(result.hashAndWhenMatchJournal).toBe(true);
    expect(result.newlyAppliedTags).toEqual([
      "0000_sad_joystick",
      "0001_add_post_idempotency_keys",
      "0002_add_post_tags_source",
      "0003_add_authors",
      "0004_shorten_author_display_name",
      "0005_update_author_display_and_x_username_lengths",
      "0006_development_activity",
      "0007_gacha_only",
      "0008_add_post_team_attribution",
    ]);
    expect(createConnectionSpy).toHaveBeenCalledTimes(1);
    expect(createConnectionSpy).toHaveBeenCalledWith({
      host: VALID_HOST,
      port: 5432,
      database: "neondb",
      user: "neondb_owner",
      password: SECRET_PASS,
      ssl: true,
      connectionTimeoutMillis: 15_000,
    });
    expect(migrateSpy).toHaveBeenCalledTimes(1);
    expect(inspectSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // 本番ホストへ --confirm-production なしで適用しようとした場合、DB 接続前に拒否される
    const connectSpy = vi.fn();
    await expect(
      runWssMigration({
        check: false,
        confirmProduction: false,
        env: {
          DATABASE_URL: PROD_URL,
          MIGRATION_EXPECTED_DB_HOST: PROD_HOST,
          MIGRATION_TARGET_ENV: "production",
          MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
        },
        deps: {
          createConnection: connectSpy,
          inspectDbState: vi.fn(),
          migrate: vi.fn(),
        },
      }),
    ).rejects.toThrow(MigrationGuardError);
    expect(connectSpy).not.toHaveBeenCalled();

    // 途中例外発生時も接続解放が必ず呼ばれ、元のエラーが維持される
    const failCloseSpy = vi.fn(async () => {
      throw new Error("close failure must not overwrite primary error");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const primaryError = new Error(`connection refused for ${VALID_URL}`);

    await expect(
      runWssMigration({
        check: false,
        env: {
          DATABASE_URL: VALID_URL,
          MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
          MIGRATION_TARGET_ENV: "staging",
          MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
        },
        deps: {
          createConnection: () => ({ db: {}, close: failCloseSpy }),
          inspectDbState: async () => {
            throw primaryError;
          },
          migrate: vi.fn(),
        },
      }),
    ).rejects.toBe(primaryError);

    expect(failCloseSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("Staging・Production ともに本番ホスト名未指定または矛盾した接続オプション時は DB 接続を一切開始しない", async () => {
    const connectSpy = vi.fn();

    // Staging で MIGRATION_PRODUCTION_DB_HOST 未指定 / 空文字
    for (const prodHost of [undefined, "", "   "]) {
      await expect(
        runWssMigration({
          check: false,
          env: {
            DATABASE_URL: VALID_URL,
            MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
            MIGRATION_TARGET_ENV: "staging",
            ...(prodHost !== undefined ? { MIGRATION_PRODUCTION_DB_HOST: prodHost } : {}),
          },
          deps: {
            createConnection: connectSpy,
            inspectDbState: vi.fn(),
            migrate: vi.fn(),
          },
        }),
      ).rejects.toThrow(MigrationGuardError);
    }

    // Production で MIGRATION_PRODUCTION_DB_HOST 未指定 / 空文字（--confirm-production ありでも拒否）
    for (const prodHost of [undefined, "", "   "]) {
      await expect(
        runWssMigration({
          check: false,
          confirmProduction: true,
          env: {
            DATABASE_URL: PROD_URL,
            MIGRATION_EXPECTED_DB_HOST: PROD_HOST,
            MIGRATION_TARGET_ENV: "production",
            ...(prodHost !== undefined ? { MIGRATION_PRODUCTION_DB_HOST: prodHost } : {}),
          },
          deps: {
            createConnection: connectSpy,
            inspectDbState: vi.fn(),
            migrate: vi.fn(),
          },
        }),
      ).rejects.toThrow(MigrationGuardError);
    }

    // 接続先を変更し得るクエリパラメータを含む矛盾 URL
    for (const badUrl of [
      `${VALID_URL}&host=${PROD_HOST}`,
      `${VALID_URL}&dbname=otherdb`,
      `${VALID_URL}&options=endpoint%3Dep-prod-real-987654`,
    ]) {
      await expect(
        runWssMigration({
          check: true,
          env: {
            DATABASE_URL: badUrl,
            MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
          },
          deps: {
            createConnection: connectSpy,
            inspectDbState: vi.fn(),
            migrate: vi.fn(),
          },
        }),
      ).rejects.toThrow(MigrationGuardError);
    }

    expect(connectSpy).not.toHaveBeenCalled();

    // 本番適用はホスト名一致と --confirm-production の両方がそろった場合のみ許可される
    const prodCloseSpy = vi.fn(async () => {});
    const prodConnectSpy = vi.fn(() => ({ db: {}, close: prodCloseSpy }));
    let prodApplied = false;
    const prodResult = await runWssMigration({
      check: false,
      confirmProduction: true,
      env: {
        DATABASE_URL: PROD_URL,
        MIGRATION_EXPECTED_DB_HOST: PROD_HOST,
        MIGRATION_TARGET_ENV: "production",
        MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
      },
      deps: {
        createConnection: prodConnectSpy,
        inspectDbState: vi.fn(async () => (prodApplied ? makeAppliedState(9) : makeEmptyState())),
        migrate: vi.fn(async () => {
          prodApplied = true;
        }),
      },
    });

    expect(prodResult.mode).toBe("apply");
    expect(prodResult.targetVerified.productionConfirmed).toBe(true);
    expect(prodConnectSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        host: PROD_HOST,
        database: "neondb",
        port: 5432,
      }),
    );
    expect(prodCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("currentSchema が public 以外なら DDL 前に停止し、適用後も public.post_idempotency_keys 欠落時は失敗とする", async () => {
    // 事前チェック: ロール同名スキーマが優先されている場合、migrate() を呼ばず中断する
    const preCloseSpy = vi.fn(async () => {});
    const preMigrateSpy = vi.fn();
    await expect(
      runWssMigration({
        check: false,
        env: {
          DATABASE_URL: VALID_URL,
          MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
          MIGRATION_TARGET_ENV: "staging",
          MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
        },
        deps: {
          createConnection: () => ({ db: {}, close: preCloseSpy }),
          inspectDbState: vi.fn(async () => ({
            ...makeAppliedState(1),
            searchPath: '"$user", public',
            currentSchema: "neondb_owner",
          })),
          migrate: preMigrateSpy,
        },
      }),
    ).rejects.toThrow(MigrationGuardError);
    expect(preMigrateSpy).not.toHaveBeenCalled();
    expect(preCloseSpy).toHaveBeenCalledTimes(1);

    // 事後チェック: 履歴は 0000・0001 一致しても public.post_idempotency_keys が作成されていなければ失敗する
    const postCloseSpy = vi.fn(async () => {});
    let callCount = 0;
    await expect(
      runWssMigration({
        check: false,
        env: {
          DATABASE_URL: VALID_URL,
          MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
          MIGRATION_TARGET_ENV: "staging",
          MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
        },
        deps: {
          createConnection: () => ({ db: {}, close: postCloseSpy }),
          inspectDbState: vi.fn(async () => {
            callCount += 1;
            if (callCount === 1) {
              return makeAppliedState(1);
            }
            return {
              ...makeAppliedState(3),
              publicTables: ["post_tags", "posts", "tags"],
            };
          }),
          migrate: vi.fn(async () => {}),
        },
      }),
    ).rejects.toThrow(MigrationGuardError);
    expect(postCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("formatSafeError は DB 生例外メッセージ内の接続文字列・パスワードを一切露出しない", () => {
    const dbError = Object.assign(new Error(`password authentication failed for ${VALID_URL}`), {
      code: "28P01",
    });
    const formatted = formatSafeError(dbError);
    const serialized = JSON.stringify(formatted);

    expect(formatted).toEqual({
      code: "MIGRATION_EXECUTION_ERROR",
      name: "Error",
      pgCode: "28P01",
      message: "DB 接続またはマイグレーション実行中にエラーが発生しました",
    });
    expect(serialized).not.toContain(SECRET_PASS);
    expect(serialized).not.toContain(VALID_HOST);
    expect(serialized).not.toContain("neondb_owner");

    const guardFormatted = formatSafeError(new MigrationGuardError("ガード拒否"));
    expect(guardFormatted).toEqual({
      code: "MIGRATION_GUARD_ERROR",
      message: "ガード拒否",
    });
  });
});

describe("migrate-ws スナップショット基準のテーブル検証（テーブル改名対応）", () => {
  const targetEnv = {
    DATABASE_URL: VALID_URL,
    MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
    MIGRATION_TARGET_ENV: "staging",
    MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
  };

  /**
   * 既存の 0000・0001（SQL・スナップショット無変更コピー）に、
   * public.tags を public.review_labels へ改名する検証用 0002 を追加したフィクスチャを作成する。
   */
  const createRenameFixture = () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "logeek-mig-rename-"));
    fs.mkdirSync(path.join(tmpDir, "meta"), { recursive: true });

    for (const tag of ["0000_sad_joystick", "0001_add_post_idempotency_keys"]) {
      fs.copyFileSync(
        path.join(DEFAULT_MIGRATIONS_FOLDER, `${tag}.sql`),
        path.join(tmpDir, `${tag}.sql`),
      );
    }
    for (const snapshot of ["0000_snapshot.json", "0001_snapshot.json"]) {
      fs.copyFileSync(
        path.join(DEFAULT_MIGRATIONS_FOLDER, "meta", snapshot),
        path.join(tmpDir, "meta", snapshot),
      );
    }

    fs.writeFileSync(
      path.join(tmpDir, "0002_rename_tags.sql"),
      'ALTER TABLE "tags" RENAME TO "review_labels";',
      "utf8",
    );

    const snapshot0001 = JSON.parse(
      fs.readFileSync(path.join(DEFAULT_MIGRATIONS_FOLDER, "meta", "0001_snapshot.json"), "utf8"),
    );
    const { "public.tags": tagsDef, ...restTables } = snapshot0001.tables;
    const snapshot0002 = {
      ...snapshot0001,
      id: "00000000-0000-4000-8000-000000000002",
      prevId: snapshot0001.id,
      tables: {
        ...restTables,
        "public.review_labels": { ...tagsDef, name: "review_labels" },
      },
    };
    fs.writeFileSync(
      path.join(tmpDir, "meta", "0002_snapshot.json"),
      JSON.stringify(snapshot0002, null, 2),
      "utf8",
    );

    const baseJournal = JSON.parse(
      fs.readFileSync(path.join(DEFAULT_MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
    );
    const journal = {
      ...baseJournal,
      entries: baseJournal.entries.slice(0, 2),
    };
    const lastWhen = journal.entries[journal.entries.length - 1].when;
    journal.entries.push({
      idx: 2,
      version: "7",
      when: lastWhen + 1000,
      tag: "0002_rename_tags",
      breakpoints: true,
    });
    fs.writeFileSync(path.join(tmpDir, "meta", "_journal.json"), JSON.stringify(journal), "utf8");

    return tmpDir;
  };

  const makeStateFor = (localEntries, appliedCount, publicTables) => ({
    database: "neondb",
    currentSchema: "public",
    searchPath: '"$user", public',
    publicTables,
    publicEnums: ["post_status"],
    migrationTableExists: true,
    migrationRows: localEntries.slice(0, appliedCount).map((entry, idx) => ({
      id: idx + 1,
      hash: entry.hash,
      created_at: String(entry.when),
    })),
    foreignKeys: [],
    checkConstraints: [],
    indexes: [],
  });

  const TABLES_V1 = ["post_idempotency_keys", "post_tags", "posts", "tags"];
  const TABLES_V2 = ["post_idempotency_keys", "post_tags", "posts", "review_labels"];

  it("テーブル改名マイグレーションの適用・--check・再実行が成功し、履歴件数が増えない", async () => {
    const tmpDir = createRenameFixture();
    try {
      const localEntries = readLocalMigrations(tmpDir);
      expect(localEntries.map((entry) => entry.snapshotTables)).toEqual([
        ["post_tags", "posts", "tags"],
        TABLES_V1,
        TABLES_V2,
      ]);

      // 1. 0001 適用済み（旧名 tags）→ 0002 適用で review_labels へ改名、履歴 1 件追加
      let applied = false;
      const migrateSpy = vi.fn(async () => {
        applied = true;
      });
      const applyResult = await runWssMigration({
        check: false,
        env: targetEnv,
        migrationsFolder: tmpDir,
        deps: {
          createConnection: () => ({ db: {}, close: vi.fn(async () => {}) }),
          inspectDbState: vi.fn(async () =>
            applied
              ? makeStateFor(localEntries, 3, TABLES_V2)
              : makeStateFor(localEntries, 2, TABLES_V1),
          ),
          migrate: migrateSpy,
        },
      });

      expect(migrateSpy).toHaveBeenCalledTimes(1);
      expect(applyResult.appliedPreviously).toBe(2);
      expect(applyResult.newlyAppliedTags).toEqual(["0002_rename_tags"]);
      expect(applyResult.after.publicTables).toContain("review_labels");
      expect(applyResult.after.publicTables).not.toContain("tags");
      expect(applyResult.after.migrationRows).toHaveLength(3);

      // 2. 続けて --check は未適用 0 件
      const checkResult = await runWssMigration({
        check: true,
        env: targetEnv,
        migrationsFolder: tmpDir,
        deps: {
          createConnection: () => ({ db: {}, close: vi.fn(async () => {}) }),
          inspectDbState: vi.fn(async () => makeStateFor(localEntries, 3, TABLES_V2)),
          migrate: vi.fn(),
        },
      });
      expect(checkResult.plan.pendingCount).toBe(0);
      expect(checkResult.plan.appliedCount).toBe(3);

      // 3. 再実行も成功し、履歴件数は 3 件のまま
      const rerunResult = await runWssMigration({
        check: false,
        env: targetEnv,
        migrationsFolder: tmpDir,
        deps: {
          createConnection: () => ({ db: {}, close: vi.fn(async () => {}) }),
          inspectDbState: vi.fn(async () => makeStateFor(localEntries, 3, TABLES_V2)),
          migrate: vi.fn(async () => {}),
        },
      });
      expect(rerunResult.newlyAppliedTags).toEqual([]);
      expect(rerunResult.after.migrationRows).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("改名後に新名テーブルが欠けている場合や、適用前に旧名テーブルが欠けている場合は検知する", () => {
    const tmpDir = createRenameFixture();
    try {
      const localEntries = readLocalMigrations(tmpDir);
      const targetMeta = { host: VALID_HOST, database: "neondb" };

      // 適用後: 履歴 3 件一致でも review_labels が無ければ失敗
      expect(() =>
        verifyPostMigrationState({
          after: makeStateFor(localEntries, 3, TABLES_V1),
          localEntries,
          targetMeta,
        }),
      ).toThrow(/review_labels/);

      // 事前: 0001 適用済み（旧名基準）なのに tags が無ければ失敗
      expect(() =>
        evaluateMigrationState({
          before: makeStateFor(localEntries, 2, ["post_idempotency_keys", "post_tags", "posts"]),
          localEntries,
          targetMeta,
        }),
      ).toThrow(/tags/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["スナップショット欠落", (dir) => fs.rmSync(path.join(dir, "meta", "0002_snapshot.json"))],
    [
      "JSON 不正",
      (dir) => fs.writeFileSync(path.join(dir, "meta", "0002_snapshot.json"), "{ not json", "utf8"),
    ],
    [
      "tables 欠落",
      (dir) =>
        fs.writeFileSync(
          path.join(dir, "meta", "0002_snapshot.json"),
          JSON.stringify({ dialect: "postgresql" }),
          "utf8",
        ),
    ],
    [
      "テーブル名欠落",
      (dir) =>
        fs.writeFileSync(
          path.join(dir, "meta", "0002_snapshot.json"),
          JSON.stringify({ dialect: "postgresql", tables: { "public.x": { schema: "" } } }),
          "utf8",
        ),
    ],
  ])(
    "スナップショットが不正（%s）な場合は検証を省略せず、DB 接続前にエラーとする",
    async (_label, corrupt) => {
      const tmpDir = createRenameFixture();
      try {
        corrupt(tmpDir);
        expect(() => readLocalMigrations(tmpDir)).toThrow(MigrationGuardError);

        const connectSpy = vi.fn();
        await expect(
          runWssMigration({
            check: true,
            env: targetEnv,
            migrationsFolder: tmpDir,
            deps: { createConnection: connectSpy, inspectDbState: vi.fn(), migrate: vi.fn() },
          }),
        ).rejects.toThrow(MigrationGuardError);
        expect(connectSpy).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );
});

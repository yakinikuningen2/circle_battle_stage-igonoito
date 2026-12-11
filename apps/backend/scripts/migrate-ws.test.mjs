import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it, vi } from "vitest";
import {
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
  it("完全一致する Neon Direct URL のみ許可し、非機密メタデータのみ返す", () => {
    const meta = validateMigrationTarget({
      databaseUrl: VALID_URL,
      expectedHost: VALID_HOST,
      expectedDbName: "neondb",
    });

    expect(meta).toEqual({
      host: VALID_HOST,
      database: "neondb",
    });
    expect(JSON.stringify(meta)).not.toContain(SECRET_PASS);
    expect(JSON.stringify(meta)).not.toContain("neondb_owner");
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

  it("--check（非破壊）では本番ホストに対しても --confirm-production なしで事前確認できる", () => {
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
      count >= 2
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

  it("初回空 DB・部分適用（0000 のみ）・全適用済み（0000+0001）の pending 判定が正確である", () => {
    const emptyPlan = evaluateMigrationState({
      before: makeEmptyState(),
      localEntries,
      targetMeta,
    });
    expect(emptyPlan).toEqual({
      appliedCount: 0,
      totalLocalCount: 2,
      pendingCount: 2,
      pendingTags: ["0000_sad_joystick", "0001_add_post_idempotency_keys"],
      historyMatchesJournal: true,
    });

    const partialPlan = evaluateMigrationState({
      before: makeAppliedState(1),
      localEntries,
      targetMeta,
    });
    expect(partialPlan).toEqual({
      appliedCount: 1,
      totalLocalCount: 2,
      pendingCount: 1,
      pendingTags: ["0001_add_post_idempotency_keys"],
      historyMatchesJournal: true,
    });

    const fullPlan = evaluateMigrationState({
      before: makeAppliedState(2),
      localEntries,
      targetMeta,
    });
    expect(fullPlan).toEqual({
      appliedCount: 2,
      totalLocalCount: 2,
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
          ...makeAppliedState(2),
          migrationRows: [
            ...makeAppliedState(2).migrationRows,
            { id: 3, hash: "0".repeat(64), created_at: "9999999999999" },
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
  });

  it("適用後検証（verifyPostMigrationState）は履歴不足・ハッシュ不一致を検知する", () => {
    expect(
      verifyPostMigrationState({
        after: makeAppliedState(2),
        localEntries,
        targetMeta,
      }),
    ).toBe(true);

    expect(() =>
      verifyPostMigrationState({
        after: makeAppliedState(1),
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
    expect(result.plan.pendingTags).toEqual(["0001_add_post_idempotency_keys"]);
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
    const inspectSpy = vi.fn(async () => (applied ? makeAppliedState(2) : makeEmptyState()));
    const migrateSpy = vi.fn(async () => {
      applied = true;
    });

    const result = await runWssMigration({
      check: false,
      env: {
        DATABASE_URL: VALID_URL,
        MIGRATION_EXPECTED_DB_HOST: VALID_HOST,
        MIGRATION_TARGET_ENV: "staging",
        MIGRATION_PRODUCTION_DB_HOST: PROD_HOST,
      },
      deps: {
        createConnection: () => ({ db: {}, close: closeSpy }),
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
    ]);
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

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadEnvFileIfExists } from "./env";

describe("loadEnvFileIfExists", () => {
  const tempDirs: string[] = [];
  const originalTestVar = process.env.BACKEND_ENV_TEST_VAR;
  const originalPresetVar = process.env.BACKEND_ENV_PRESET_VAR;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    if (originalTestVar === undefined) {
      delete process.env.BACKEND_ENV_TEST_VAR;
    } else {
      process.env.BACKEND_ENV_TEST_VAR = originalTestVar;
    }
    if (originalPresetVar === undefined) {
      delete process.env.BACKEND_ENV_PRESET_VAR;
    } else {
      process.env.BACKEND_ENV_PRESET_VAR = originalPresetVar;
    }
  });

  it("ファイルが存在しない場合は false を返し例外を投げない", () => {
    expect(loadEnvFileIfExists("/nonexistent/path/.env")).toBe(false);
  });

  it("存在する .env ファイルを読み込み、既存の環境変数は上書きしない", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "logeek-env-"));
    tempDirs.push(tempDir);
    const envPath = path.join(tempDir, ".env");
    writeFileSync(
      envPath,
      "BACKEND_ENV_TEST_VAR=from-file\nBACKEND_ENV_PRESET_VAR=from-file\n",
      "utf-8",
    );

    process.env.BACKEND_ENV_PRESET_VAR = "already-set";

    expect(loadEnvFileIfExists(envPath)).toBe(true);
    expect(process.env.BACKEND_ENV_TEST_VAR).toBe("from-file");
    expect(process.env.BACKEND_ENV_PRESET_VAR).toBe("already-set");
  });
});

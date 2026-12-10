import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(__dirname, "..");

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 250;
const REQUEST_TIMEOUT_MS = 5_000;
const MAX_LOG_CHARS = 32_768;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("空きポートの取得に失敗しました")));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(port);
      });
    });
  });

const resolveWranglerBin = () => {
  const require = createRequire(import.meta.url);
  const wranglerPkgPath = require.resolve("wrangler/package.json");
  const wranglerPkg = JSON.parse(fs.readFileSync(wranglerPkgPath, "utf8"));
  const relBin = typeof wranglerPkg.bin === "string" ? wranglerPkg.bin : wranglerPkg.bin?.wrangler;
  if (!relBin) {
    throw new Error("wrangler 実行ファイルの解決に失敗しました");
  }
  return path.resolve(path.dirname(wranglerPkgPath), relBin);
};

const redactSecrets = (text, secrets) => {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return result;
};

const appendBounded = (current, chunk) => {
  const next = current + chunk;
  return next.length > MAX_LOG_CHARS ? next.slice(next.length - MAX_LOG_CHARS) : next;
};

const stopWorkerProcess = async (child) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const waitForExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(false);
      }, timeoutMs);
      child.once("exit", onExit);
    });

  if (process.platform === "win32") {
    if (child.pid !== undefined) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }
    await waitForExit(5_000);
    return;
  }

  // POSIX ではプロセスグループ単位で停止し、孫プロセス（workerd）の残留を防ぐ
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // 既に終了している場合は無視する
      }
    }
  }

  const exitedGracefully = await waitForExit(3_000);
  if (!exitedGracefully && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // 既に終了している場合は無視する
      }
    }
    await waitForExit(2_000);
  }
};

const waitForWorkerReady = async (baseUrl, child, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `wrangler dev が起動待機中に終了しました (code=${child.exitCode}, signal=${child.signalCode})`,
      );
    }

    try {
      const res = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      // HTTP 応答が返った時点で待受完了とする（具体的な契約検証は次ステップで厳密に行う）
      await res.text();
      return;
    } catch {
      await sleep(POLL_INTERVAL_MS);
    }
  }

  throw new Error(`wrangler dev の起動が ${timeoutMs}ms 以内に完了しませんでした`);
};

const runSmokeAssertions = async (baseUrl) => {
  // 1. GET /health が 200 かつ {"ok":true} を返すこと
  const healthRes = await fetch(`${baseUrl}/health`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const healthText = await healthRes.text();
  if (healthRes.status !== 200) {
    throw new Error(`GET /health のステータスが不正です: expected=200 actual=${healthRes.status}`);
  }
  let healthJson;
  try {
    healthJson = JSON.parse(healthText);
  } catch {
    throw new Error(`GET /health が不正な JSON を返しました: ${healthText}`);
  }
  if (
    healthJson === null ||
    typeof healthJson !== "object" ||
    healthJson.ok !== true ||
    Object.keys(healthJson).length !== 1
  ) {
    throw new Error(`GET /health のレスポンス本文が不正です: ${healthText}`);
  }

  // 2. 認証ヘッダーなしの POST /api/posts が 401 UNAUTHORIZED を返すこと
  //    ※ INTERNAL_API_SECRET が c.env へ渡っていない場合は 500 になるため、
  //       401 の確認により c.env へのバインド成功も同時に検証できる
  const unauthPostRes = await fetch(`${baseUrl}/api/posts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      title: "CI Smoke Test",
      url: "https://example.com/smoke",
      authorDiscordId: "123456789012345678",
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const unauthPostText = await unauthPostRes.text();
  if (unauthPostRes.status !== 401) {
    throw new Error(
      `認証なし POST /api/posts のステータスが不正です: expected=401 actual=${unauthPostRes.status}`,
    );
  }
  let unauthPostJson;
  try {
    unauthPostJson = JSON.parse(unauthPostText);
  } catch {
    throw new Error(`POST /api/posts が不正な JSON を返しました: ${unauthPostText}`);
  }
  if (unauthPostJson?.error?.code !== "UNAUTHORIZED") {
    throw new Error(`POST /api/posts のエラーコードが不正です: ${unauthPostText}`);
  }

  // 3. 未定義ルートが統一 404 JSON を返すこと
  const notFoundRes = await fetch(`${baseUrl}/__worker-smoke-not-found`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const notFoundText = await notFoundRes.text();
  if (notFoundRes.status !== 404) {
    throw new Error(
      `未定義ルートのステータスが不正です: expected=404 actual=${notFoundRes.status}`,
    );
  }
  let notFoundJson;
  try {
    notFoundJson = JSON.parse(notFoundText);
  } catch {
    throw new Error(`未定義ルートが不正な JSON を返しました: ${notFoundText}`);
  }
  if (notFoundJson?.error?.code !== "NOT_FOUND") {
    throw new Error(`未定義ルートのエラーコードが不正です: ${notFoundText}`);
  }
};

const main = async () => {
  const internalApiSecret = process.env.INTERNAL_API_SECRET?.trim() ?? "";
  const hyperdriveUrl =
    process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim() ?? "";

  if (!internalApiSecret) {
    throw new Error("環境変数 INTERNAL_API_SECRET を設定してから実行してください");
  }
  if (/[\r\n]/.test(internalApiSecret)) {
    throw new Error("INTERNAL_API_SECRET に改行文字は使用できません");
  }
  if (!hyperdriveUrl) {
    throw new Error(
      "環境変数 CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE を設定してから実行してください",
    );
  }

  const rawTimeout = process.env.WORKER_SMOKE_TIMEOUT_MS?.trim();
  const startupTimeoutMs =
    rawTimeout && /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : DEFAULT_STARTUP_TIMEOUT_MS;

  const port = await getFreePort();
  const inspectorPort = await getFreePort();
  const wranglerBin = resolveWranglerBin();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "logeek-worker-smoke-"));
  const persistDir = path.join(tmpDir, "state");
  const envFilePath = path.join(tmpDir, ".dev.vars");
  fs.writeFileSync(envFilePath, `INTERNAL_API_SECRET=${internalApiSecret}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  const secretsToRedact = [internalApiSecret, hyperdriveUrl];
  let stdoutLog = "";
  let stderrLog = "";
  let child;

  const handleTerminationSignal = async (signal) => {
    await stopWorkerProcess(child);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  process.once("SIGINT", () => void handleTerminationSignal("SIGINT"));
  process.once("SIGTERM", () => void handleTerminationSignal("SIGTERM"));

  try {
    child = spawn(
      process.execPath,
      [
        wranglerBin,
        "dev",
        "--config",
        "wrangler.jsonc",
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        String(port),
        "--inspector-port",
        String(inspectorPort),
        "--persist-to",
        persistDir,
        "--env-file",
        envFilePath,
        "--show-interactive-dev-session=false",
      ],
      {
        cwd: backendDir,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: hyperdriveUrl,
          WRANGLER_SEND_METRICS: "false",
          CI: "true",
        },
      },
    );

    child.stdout?.on("data", (chunk) => {
      stdoutLog = appendBounded(stdoutLog, String(chunk));
    });
    child.stderr?.on("data", (chunk) => {
      stderrLog = appendBounded(stderrLog, String(chunk));
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForWorkerReady(baseUrl, child, startupTimeoutMs);
    await runSmokeAssertions(baseUrl);

    console.log(
      "Workers runtime smoke test passed: GET /health (200), POST /api/posts without auth (401), unknown route (404)",
    );
  } catch (error) {
    console.error(
      "Workers runtime smoke test failed:",
      error instanceof Error ? error.message : String(error),
    );
    if (stdoutLog.trim()) {
      console.error("--- wrangler stdout ---\n" + redactSecrets(stdoutLog.trim(), secretsToRedact));
    }
    if (stderrLog.trim()) {
      console.error("--- wrangler stderr ---\n" + redactSecrets(stderrLog.trim(), secretsToRedact));
    }
    process.exitCode = 1;
  } finally {
    await stopWorkerProcess(child);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
};

await main();

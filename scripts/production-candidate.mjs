import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const productionBackend = "logeek-backend-staging";
const backendOrigin = "https://logeek-backend-staging.ikumi-w0613.workers.dev";
const watched = new Set(["bot", "backend", "frontend"]);
function requireConfig(ok, message) {
  if (!ok) throw new Error(message);
}

export function parseBuildConfig(raw, release) {
  requireConfig(watched.has(release.service), "Worker build target not allowed");
  let c;
  try {
    c = JSON.parse(raw ?? "");
  } catch {
    throw new Error("Set reviewed LOGEEK_WORKER_BUILD_CONFIG before use");
  }
  requireConfig(
    c && typeof c === "object" && !Array.isArray(c) && c.name === release.worker,
    "Reviewed Worker build config has the wrong name",
  );
  const keys =
    release.service === "frontend"
      ? ["name", "compatibilityDate", "compatibilityFlags", "observability", "env"]
      : [
          "name",
          "main",
          "compatibility_date",
          "compatibility_flags",
          "vars",
          "services",
          "hyperdrive",
          "observability",
          "durable_objects",
          "placement",
          "limits",
        ];
  requireConfig(
    Object.keys(c).every((key) => keys.includes(key)),
    "Build settings contain unsupported changes, triggers, or migrations",
  );
  if (release.service === "frontend") {
    requireConfig(
      typeof c.compatibilityDate === "string" &&
        c.env?.ASSETS?.type === "assets" &&
        Object.values(c.env).every((v) => ["assets", "text", "json", "secret"].includes(v?.type)) &&
        Object.values(c.env).filter((v) => v.type === "assets").length === 1,
      "Reviewed Frontend configuration is incomplete",
    );
  } else {
    requireConfig(
      c.main === "src/worker.ts" && typeof c.compatibility_date === "string",
      "Reviewed Worker entrypoint or date is invalid",
    );
    if (release.service === "bot")
      requireConfig(
        c.services?.length === 1 &&
          c.services[0].binding === "BACKEND" &&
          c.services[0].service === productionBackend &&
          !c.services[0].environment &&
          !c.hyperdrive,
        "Reviewed Bot Backend target is not production",
      );
    if (release.service === "backend")
      requireConfig(
        c.hyperdrive?.length === 1 &&
          c.hyperdrive[0].binding === "HYPERDRIVE" &&
          c.hyperdrive[0].id === "d72a1c79da134a8fa95e0b3c70a352ee" &&
          !c.hyperdrive[0].localConnectionString,
        "Reviewed Backend Hyperdrive target is not production",
      );
  }
  return c;
}

export function uploadFromCheckout(release, tag, active, env, run = execFileSync) {
  const checkedOut = run("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const changed = run("git", ["status", "--porcelain", "--untracked-files=all"], {
    encoding: "utf8",
  }).trim();
  requireConfig(
    checkedOut === release.sha && !changed,
    "Candidate requires a clean checkout of the verified SHA",
  );
  const config = parseBuildConfig(env.LOGEEK_WORKER_BUILD_CONFIG, release);
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CI: "true",
    WRANGLER_SEND_METRICS: "false",
    NEXT_PUBLIC_API_URL: backendOrigin,
  };
  const deployEnv = {
    ...baseEnv,
    CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
  };
  const cwd = resolve("apps", release.service);
  const job = (args, options) => {
    try {
      return run("pnpm", args, { cwd, timeout: 240000, stdio: "ignore", ...options });
    } catch {
      throw new Error(
        "Candidate build/upload failed for " + release.service + "; no traffic switched",
      );
    }
  };
  if (release.service === "frontend") {
    requireConfig(
      active.bindings.some((b) => b.name === "ASSETS" && b.type === "assets"),
      "Active Frontend asset binding unavailable",
    );
    job(["exec", "cf", "build"], { env: baseEnv });
    const generated = resolve(cwd, ".cloudflare/output/v1/workers/default/worker.config.json");
    const meta = JSON.parse(readFileSync(generated, "utf8"));
    requireConfig(
      meta.name === "logeek-frontend-poc" && meta.manifest && meta.assets,
      "Unrecognized Frontend build layout",
    );
    writeFileSync(generated, JSON.stringify({ ...meta, ...config, previewUrls: false }));
    const output = job(
      ["exec", "cf", "workers", "versions", "create", "--prebuilt", "--tag", tag],
      {
        env: deployEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return uploadedFrontendVersion(output);
  }

  const file = resolve(cwd, "wrangler.approved-production.json");
  writeFileSync(file, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  job(
    [
      "exec",
      "wrangler",
      "versions",
      "upload",
      "--config",
      file,
      "--tag",
      tag,
      "--keep-vars",
      "--dry-run",
    ],
    { env: baseEnv },
  );
  const output = resolve(cwd, "wrangler.production-upload.ndjson");
  job(
    [
      "exec",
      "wrangler",
      "versions",
      "upload",
      "--config",
      file,
      "--tag",
      tag,
      "--keep-vars",
      "--strict",
    ],
    { env: { ...deployEnv, WRANGLER_OUTPUT_FILE_PATH: output } },
  );
  const events = readFileSync(output, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const matches = events.filter(
    (row) => row.type === "version-upload" && row.worker_name === release.worker,
  );
  requireConfig(matches.length === 1, "Could not identify the Wrangler upload receipt");
  return matches[0].version_id;
}

export function uploadedFrontendVersion(output) {
  const lines = [...output.matchAll(/^\s*Worker Version ID:\s+([a-f0-9-]{36})\s*$/gim)];
  requireConfig(lines.length === 1, "Could not identify the Frontend upload receipt");
  return lines[0][1];
}

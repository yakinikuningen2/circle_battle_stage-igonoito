import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const worker = "logeek-backend-staging";
const repository = "yakinikuningen2/circle_battle_stage-igonoito";
const stagingHyperdrive = "99db99d2787b41c0a2676d416b4497e6";
const origin = "https://logeek-backend-staging.ikumi-w0613.workers.dev";
const releaseTag = /^gh-([a-f0-9]{40})-\d+-\d+$/;
const sha = /^[a-f0-9]{40}$/;
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const rootInputs = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".npmrc",
  ".pnpmfile.cjs",
  "pnpmfile.cjs",
  "tsconfig.base.json",
]);

function requireThat(value, message) {
  if (!value) throw new DeployError(message);
}

class DeployError extends Error {}

export function hasBackendChanges(paths) {
  return paths.some(
    (path) =>
      !/\.mdx?$/i.test(path) &&
      (/^(apps\/backend\/|packages\/shared\/|patches\/)/.test(path) || rootInputs.has(path)),
  );
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}

const digest = (value) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");

function activeVersion(result) {
  const deployment = result?.deployments?.[0];
  requireThat(
    uuid.test(deployment?.id ?? "") &&
      deployment.versions?.length === 1 &&
      deployment.versions[0].percentage === 100 &&
      uuid.test(deployment.versions[0].version_id),
    "Expected one existing Staging deployment at 100%; review Cloudflare manually.",
  );
  return { deployment: deployment.id, version: deployment.versions[0].version_id };
}

function versionContract(version) {
  const bindings = version?.env;
  requireThat(
    uuid.test(version?.id ?? "") &&
      bindings?.HYPERDRIVE?.type === "hyperdrive" &&
      bindings.HYPERDRIVE.id === stagingHyperdrive &&
      bindings?.POST_BROADCAST_HUB?.type === "durable_object_namespace" &&
      bindings.POST_BROADCAST_HUB.class_name === "PostBroadcastHub" &&
      bindings?.INTERNAL_API_SECRET?.type === "secret_text" &&
      version.compatibility_date &&
      version.main_module &&
      (version.migration_tag === undefined || version.migration_tag === "v1"),
    "Unexpected Staging runtime binding, migration tag or entry point.",
  );
  // Cloudflare's version GET excludes secrets' values; never print the version or its bindings.
  return digest({
    bindings,
    compatibility_date: version.compatibility_date,
    compatibility_flags: [...(version.compatibility_flags ?? [])].sort(),
    assets: version.assets ?? null,
    cache_options: version.cache_options ?? null,
    exports: version.exports ?? null,
    limits: version.limits ?? null,
    containers: version.containers ?? null,
    main_module: version.main_module,
  });
}

function workerContract(info) {
  requireThat(
    info?.name === worker &&
      info.subdomain?.enabled === true &&
      info.subdomain.previews_enabled === false,
    "Expected the existing Staging worker with workers.dev enabled and version previews disabled.",
  );
  return digest({
    subdomain: info.subdomain,
    observability: info.observability ?? null,
    logpush: info.logpush ?? false,
    tail_consumers: info.tail_consumers ?? [],
    placement: info.placement ?? null,
  });
}

export async function inspectStage({ cloudflare }) {
  const [info, deployments, latest] = await Promise.all([
    cloudflare("worker"),
    cloudflare("deployments"),
    cloudflare("latest"),
  ]);
  const active = activeVersion(deployments);
  requireThat(
    latest?.id === active.version,
    "A different version is uploaded but not active; inspect it before proceeding.",
  );
  requireThat(
    latest.migration_tag === "v1",
    "Expected active Staging Durable Object migration tag v1.",
  );
  const contract = versionContract(latest);
  const settings = workerContract(info);
  return {
    ...active,
    tag: latest.annotations?.["workers/tag"],
    contract,
    settings,
    approval: digest({ contract, settings }),
  };
}

export function resolveReleaseBase(active, bootstrap) {
  const taggedSha = releaseTag.exec(active.tag ?? "")?.[1];
  if (taggedSha) return taggedSha;
  const [version, commit, extra] = (bootstrap ?? "").split(":");
  requireThat(
    uuid.test(version) &&
      version === active.version &&
      sha.test(commit ?? "") &&
      extra === undefined,
    "Untagged Staging version has no reviewed bootstrap UUID and SHA. Check the runbook.",
  );
  return commit;
}

export async function deployStage({
  cloudflare,
  head,
  tag,
  approved,
  bootstrap,
  backendChangedSince,
  verifyReviewedTree,
  readMain,
  upload,
  smoke,
  report,
}) {
  requireThat(
    sha.test(head) && sha256.test(approved),
    "Missing reviewed Staging runtime fingerprint.",
  );
  requireThat((await readMain()) === head, "CI passed for a superseded main commit; skipped.");
  const previous = await inspectStage({ cloudflare });
  requireThat(
    previous.approval === approved,
    "Staging runtime settings changed; review before deploying.",
  );
  const base = resolveReleaseBase(previous, bootstrap);
  if (!(await backendChangedSince(base, head))) {
    await report("No Staging Backend build inputs changed since deployed commit " + base + ".");
    return;
  }
  await verifyReviewedTree(head);
  await smoke();
  requireThat((await readMain()) === head, "CI passed for a superseded main commit; skipped.");
  await report("Previous Staging version: " + previous.version);
  await upload(tag);
  const candidate = await cloudflare("latest");
  requireThat(
    candidate?.id !== previous.version && candidate?.annotations?.["workers/tag"] === tag,
    "Expected our uniquely tagged Staging version; refused to activate another upload.",
  );
  requireThat(
    !candidate.migrations || Object.keys(candidate.migrations).length === 0,
    "The new Staging version declares Durable Object migrations; version was NOT activated.",
  );
  requireThat(
    versionContract(candidate) === previous.contract,
    "New version changes runtime settings or bindings; version was NOT activated.",
  );
  const [info, current, currentHead] = await Promise.all([
    cloudflare("worker"),
    cloudflare("deployments"),
    readMain(),
  ]);
  requireThat(
    workerContract(info) === previous.settings &&
      activeVersion(current).deployment === previous.deployment &&
      currentHead === head,
    "Cloudflare or GitHub main changed before activation; version was NOT activated.",
  );
  await report("Candidate Staging version: " + candidate.id);
  await cloudflare("activate", candidate.id);
  const deployed = activeVersion(await cloudflare("deployments"));
  requireThat(deployed.version === candidate.id, "Could not verify the activated Staging version.");
  await smoke();
  await report("Staging /health and /api/posts smoke passed for " + head + ".");
}

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function runtimeTree(head) {
  return digest(
    [
      "apps/backend/drizzle",
      "apps/backend/wrangler.jsonc",
      "apps/backend/scripts/migrate-ws.mjs",
      "apps/backend/drizzle.config.ts",
      "apps/backend/src/db/schema.ts",
    ].map((path) => git("rev-parse", head + ":" + path)),
  );
}

function requireAncestor(before, head, errorMessage, runGit = git) {
  try {
    runGit("merge-base", "--is-ancestor", before, head);
  } catch {
    throw new DeployError(errorMessage);
  }
}

export function backendChangedSince(before, head, runGit = git) {
  requireAncestor(
    before,
    head,
    "Deployed Backend commit is not an ancestor of main. Review Staging.",
    runGit,
  );
  return hasBackendChanges(
    runGit("diff", "--name-only", "--no-renames", "-z", before, head, "--").split("\0"),
  );
}

function preflight(env) {
  const head = env.GITHUB_SHA ?? "";
  const before = env.PUSH_BEFORE ?? "";
  requireThat(
    sha.test(head) && git("rev-parse", "HEAD") === head,
    "Checked out SHA did not match CI.",
  );
  requireThat(
    sha.test(before) && !/^0+$/.test(before),
    "Missing previous main commit; review the first deploy manually.",
  );
  requireAncestor(before, head, "The main push was not a fast-forward; skipped.");
  const enabled = env.STAGING_BACKEND_AUTODEPLOY === "true";
  appendFileSync(env.GITHUB_OUTPUT, "enabled=" + (enabled ? "true" : "false") + "\n");
}

async function getJson(url, token, { body } = {}) {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: {
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  requireThat(res.ok, "Remote verification failed (HTTP " + res.status + ").");
  return res.json();
}

export async function checkStagingSmoke(
  read = getJson,
  wait = () => new Promise((resolve) => setTimeout(resolve, 2500)),
) {
  for (let n = 0; n < 4; n++) {
    try {
      const health = await read(origin + "/health");
      const list = await read(origin + "/api/posts");
      if (
        health?.ok === true &&
        Array.isArray(list?.posts) &&
        list.posts.every(
          (post) =>
            uuid.test(post?.id ?? "") &&
            typeof post.title === "string" &&
            (post.status === "wip" || post.status === "published"),
        )
      )
        return;
    } catch {
      // Only retry the public, credential-free GETs.
    }
    if (n < 3) await wait();
  }
  throw new DeployError("Staging /health or /api/posts failed; see the run summary for recovery.");
}

function cloudflareClient(env) {
  requireThat(
    /^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "") && env.CLOUDFLARE_API_TOKEN,
    "Missing verified Cloudflare Staging account ID or deployment token.",
  );
  const base = "https://api.cloudflare.com/client/v4/accounts/" + env.CLOUDFLARE_ACCOUNT_ID;
  const model = base + "/workers/workers/" + worker;
  const deployments = base + "/workers/scripts/" + worker + "/deployments";
  return async (operation, version) => {
    const urls = {
      worker: model,
      latest: model + "/versions/latest",
      deployments,
      activate: deployments,
    };
    const data = await getJson(urls[operation], env.CLOUDFLARE_API_TOKEN, {
      body:
        operation === "activate"
          ? {
              strategy: "percentage",
              versions: [{ version_id: version, percentage: 100 }],
            }
          : undefined,
    });
    requireThat(
      data.success === true && data.result,
      "Cloudflare operation failed without confirmed result.",
    );
    return data.result;
  };
}

async function main(mode, env) {
  if (mode === "reviewed-tree") {
    console.log(runtimeTree(git("rev-parse", "HEAD")));
    return;
  }
  if (mode === "preflight") {
    preflight(env);
    return;
  }
  const cloudflare = cloudflareClient(env);
  if (mode === "inspect") {
    const state = await inspectStage({ cloudflare });
    console.log(
      JSON.stringify({ worker, version: state.version, approvedCfSettings: state.approval }),
    );
    return;
  }
  requireThat(
    mode === "deploy" &&
      env.CI === "true" &&
      env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_EVENT_NAME === "push" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REPOSITORY === repository &&
      env.GH_TOKEN &&
      /^\d+$/.test(env.GITHUB_RUN_ID) &&
      /^\d+$/.test(env.GITHUB_RUN_ATTEMPT) &&
      git("rev-parse", "HEAD") === env.GITHUB_SHA,
    "Refused to run outside the verified main CI push.",
  );
  await deployStage({
    cloudflare,
    head: env.GITHUB_SHA,
    approved: env.STAGING_BACKEND_APPROVED_CF_SETTINGS,
    bootstrap: env.STAGING_BACKEND_BOOTSTRAP,
    backendChangedSince,
    verifyReviewedTree: (head) =>
      requireThat(
        runtimeTree(head) === env.STAGING_BACKEND_REVIEWED_TREE,
        "Staging Wrangler or DB migration files are not reviewed; approve the new fingerprint after manual checks.",
      ),
    tag: "gh-" + env.GITHUB_SHA + "-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT,
    readMain: async () =>
      (
        await getJson(
          "https://api.github.com/repos/" + repository + "/git/ref/heads/main",
          env.GH_TOKEN,
        )
      ).object?.sha,
    upload: async (tag) => {
      // Do not put the GitHub token or other task secrets into Wrangler's environment.
      const wranglerEnv = { ...env };
      delete wranglerEnv.GH_TOKEN;
      const upload = spawnSync(
        "pnpm",
        [
          "--filter",
          "@logeek/backend",
          "exec",
          "wrangler",
          "versions",
          "upload",
          "--config",
          "wrangler.jsonc",
          "--env",
          "staging",
          "--name",
          worker,
          "--keep-vars",
          "--tag",
          tag,
        ],
        { env: wranglerEnv, stdio: "ignore", timeout: 300_000 },
      );
      requireThat(upload.status === 0, "Staging version upload failed. No version was activated.");
    },
    smoke: checkStagingSmoke,
    report: async (line) => {
      console.log(line);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, line + "\n\n");
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2], process.env).catch((error) => {
    // Do not print remote responses, URLs, or thrown errors that might carry credentials.
    console.error(
      error instanceof DeployError
        ? error.message
        : "Unexpected Staging deployment error; see provider dashboard.",
    );
    process.exitCode = 1;
  });
}

import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { uploadFromCheckout } from "./production-candidate.mjs";

const repository = "yakinikuningen2/circle_battle_stage-igonoito";
const repoPath = "/repos/" + repository;
const targets = {
  bot: "logeek-bot-staging",
  backend: "logeek-backend-staging",
  frontend: "logeek-frontend-staging",
};
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function requireCheck(ok, reason) {
  if (!ok) throw new Error(reason);
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sorted(value[k])]),
    );
  return value;
}

export function parseRelease(env) {
  const service = env.LOGEEK_RELEASE_SERVICE;
  const sha = env.GITHUB_SHA;
  const previous = env.LOGEEK_PREVIOUS_VERSION_ID;
  requireCheck(
    env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_RUN_ATTEMPT === "1",
    "Only a fresh manual workflow from canonical main is permitted",
  );
  requireCheck(Object.hasOwn(targets, service), "Unknown Worker selection");
  requireCheck(
    /^[a-f0-9]{40}$/.test(sha ?? "") && uuid.test(previous ?? ""),
    "Invalid commit or version IDs",
  );
  return {
    service,
    worker: targets[service],
    environment: "production-" + service,
    sha,
    previous,
  };
}

export async function checkMainAndCI(release, github) {
  const current = await github(repoPath + "/git/ref/heads/main");
  requireCheck(current?.object?.sha === release.sha, "main moved; start a new request");
  const q = new URLSearchParams({
    branch: "main",
    event: "push",
    head_sha: release.sha,
    status: "success",
  });
  const ci = await github(repoPath + "/actions/workflows/ci.yml/runs?" + q.toString());
  requireCheck(
    ci?.workflow_runs?.some(
      (r) =>
        r.conclusion === "success" &&
        r.event === "push" &&
        r.head_branch === "main" &&
        r.head_sha === release.sha &&
        r.head_repository?.full_name === repository,
    ),
    "No successful canonical main CI run for this commit",
  );
}

export async function checkReview(release, github, env) {
  requireCheck(
    env.LOGEEK_PRODUCTION_DEPLOY_ENABLED === "true" &&
      env.LOGEEK_RELEASE_ENVIRONMENT === release.environment &&
      /^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? "") &&
      /^[1-9][0-9]*$/.test(env.GITHUB_ACTOR_ID ?? "") &&
      env.GITHUB_TRIGGERING_ACTOR,
    "Missing production authorization",
  );
  const info = await github(repoPath + "/environments/" + release.environment);
  const rule = info?.protection_rules?.find(
    (r) => r.type === "required_reviewers" && r.prevent_self_review === true,
  );
  const reviewers = new Set(
    rule?.reviewers?.filter((r) => r.type === "User").map((r) => String(r.reviewer?.id)),
  );
  requireCheck(
    info?.name === release.environment &&
      info?.deployment_branch_policy?.custom_branch_policies === true &&
      reviewers.size >= 2 &&
      !reviewers.has("undefined"),
    "Production Environment needs two named reviewers and self-review prevention",
  );
  const branchRules = await github(
    repoPath + "/environments/" + release.environment + "/deployment-branch-policies",
  );
  requireCheck(
    branchRules?.total_count === 1 &&
      branchRules?.branch_policies?.length === 1 &&
      branchRules.branch_policies[0].name === "main" &&
      branchRules.branch_policies[0].type === "branch",
    "Production Environment must allow only the main branch",
  );
  const reviews = await github(repoPath + "/actions/runs/" + env.GITHUB_RUN_ID + "/approvals");
  const matches = (a) =>
    a?.environments?.some((e) => e.name === release.environment && e.id === info.id);
  requireCheck(
    Array.isArray(reviews) &&
      !reviews.some((a) => a.state === "rejected" && matches(a)) &&
      reviews.some(
        (a) =>
          a.state === "approved" &&
          matches(a) &&
          reviewers.has(String(a.user?.id)) &&
          String(a.user.id) !== env.GITHUB_ACTOR_ID &&
          a.user.login &&
          a.user.login.toLowerCase() !== env.GITHUB_TRIGGERING_ACTOR.toLowerCase(),
      ),
    "No approval from a different configured reviewer for this run",
  );
}

function configOf(v) {
  requireCheck(
    Array.isArray(v?.bindings) && typeof v.compatibility_date === "string",
    "Cloudflare version settings incomplete; no release",
  );
  return {
    bindings: v.bindings
      .map((b) => (b.type === "secret_text" ? { name: b.name, type: b.type } : b))
      .sort((a, b) => String(a.name).localeCompare(String(b.name))),
    date: v.compatibility_date,
    flags: [...(v.compatibility_flags ?? [])].sort(),
    assets: v.assets?.config ?? null,
    limits: v.limits ?? null,
    placement: v.placement ?? null,
    observability: v.observability ?? null,
    logpush: v.logpush ?? null,
    cache: v.cache_options ?? null,
    exports: v.exports ?? null,
    containers: v.containers ?? null,
    migrations: v.migrations ?? null,
  };
}

const activeDeployment = (d, version) => {
  const current = d?.deployments?.[0];
  return uuid.test(current?.id ?? "") &&
    current?.versions?.length === 1 &&
    current.versions[0].version_id === version &&
    current.versions[0].percentage === 100
    ? current.id
    : null;
};

export async function promote(
  release,
  { github, cloudflare, env, upload, probe = checkHealth, log = console.log },
) {
  await checkReview(release, github, env);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const workerId = env.CLOUDFLARE_WORKER_ID;
  requireCheck(
    /^[a-f0-9]{32}$/.test(account ?? "") && /^[a-z0-9-]{1,80}$/.test(workerId ?? ""),
    "Missing production account or immutable Worker ID",
  );
  const prefix = "/accounts/" + account + "/workers";
  const versionPath = prefix + "/workers/" + workerId;
  const deployPath = prefix + "/scripts/" + release.worker + "/deployments";
  const worker = await cloudflare(versionPath);
  requireCheck(
    worker?.name === release.worker && worker?.id === workerId,
    "Configured Worker does not match the approved production target",
  );
  const previousDeployment = activeDeployment(await cloudflare(deployPath), release.previous);
  requireCheck(
    previousDeployment,
    "Active version does not match expected 100%; do not replace a split",
  );
  const original = await cloudflare(versionPath + "/versions/" + release.previous);
  requireCheck(original?.id === release.previous, "Could not read rollback version");
  await checkMainAndCI(release, github);
  const tag = "ci-" + release.sha + "-" + env.GITHUB_RUN_ID;
  // Upload is created in this approved invocation, from its exact checkout.
  // No user-supplied candidate UUID can reach the deployment API.
  const uploadedId = await upload(release, tag, original);
  const candidate = await cloudflare(versionPath + "/versions/latest");
  const version = candidate?.id;
  requireCheck(
    uuid.test(version ?? "") &&
      version === uploadedId &&
      version !== release.previous &&
      candidate.annotations?.["workers/tag"] === tag,
    "The latest version isn't the candidate uploaded by this run; no traffic changed",
  );
  const next = configOf(candidate);
  requireCheck(
    JSON.stringify(sorted(configOf(original))) === JSON.stringify(sorted(next)),
    "Candidate Worker settings differ from active; review configuration separately",
  );
  if (release.service === "backend")
    requireCheck(
      next.bindings.some(
        (b) =>
          b.type === "hyperdrive" &&
          b.name === "HYPERDRIVE" &&
          b.id === "d72a1c79da134a8fa95e0b3c70a352ee",
      ),
      "Production Backend binding mismatch",
    );
  if (release.service === "bot")
    requireCheck(
      next.bindings.some(
        (b) => b.type === "service" && b.name === "BACKEND" && b.service === targets.backend,
      ),
      "Production Bot backend binding mismatch",
    );
  await checkMainAndCI(release, github);
  requireCheck(
    activeDeployment(await cloudflare(deployPath), release.previous) === previousDeployment,
    "Active Worker changed during preflight",
  );
  log("Requested promotion " + release.worker + ": " + release.previous + " -> " + version);
  // Never retry the traffic change automatically.
  const applied = await cloudflare(deployPath, {
    strategy: "percentage",
    versions: [{ version_id: version, percentage: 100 }],
  });
  requireCheck(
    uuid.test(applied?.id ?? "") &&
      activeDeployment(await cloudflare(deployPath), version) === applied.id,
    "Promotion submitted, but active version is not verified; check Cloudflare before retrying",
  );
  try {
    await probe(release.service);
  } catch {
    throw new Error(
      "Version " +
        version +
        " is active, but the health check failed. Previous version: " +
        release.previous +
        ". Review or roll back via the approved process. No automatic retry.",
    );
  }
  requireCheck(
    activeDeployment(await cloudflare(deployPath), version) === applied.id,
    "Active deployment changed during health checks; inspect Cloudflare before making another change",
  );
  log("Verified active version and health " + version + "; rollback reference " + release.previous);
}

const origins = Object.fromEntries(
  Object.entries(targets).map(([k, v]) => [k, "https://" + v + ".ikumi-w0613.workers.dev"]),
);
export async function checkHealth(service, request = fetch) {
  const options = { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10000) };
  if (service === "bot") {
    const r = await request(origins.bot + "/interactions", {
      ...options,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    requireCheck(r.status === 401, "Bot signature gate did not respond as expected");
    return;
  }
  if (service === "backend") {
    const health = await request(origins.backend + "/health", options);
    requireCheck(
      health.ok &&
        health.headers.get("Content-Type")?.includes("application/json") &&
        (await health.json())?.ok === true,
      "Backend health status was not ok",
    );
  }
  const workList = await request(origins.backend + "/api/posts", {
    ...options,
    ...(service === "frontend" ? { headers: { Origin: origins.frontend } } : {}),
  });
  requireCheck(
    workList.ok &&
      workList.headers.get("Content-Type")?.includes("application/json") &&
      Array.isArray((await workList.json())?.posts),
    "Backend work list unavailable",
  );
  if (service === "frontend") {
    requireCheck(
      workList.headers.get("Access-Control-Allow-Origin") === origins.frontend,
      "Frontend cannot read the work list",
    );
    const page = await request(origins.frontend + "/", options);
    requireCheck(
      page.ok && page.headers.get("Content-Type")?.includes("text/html"),
      "Frontend home unavailable",
    );
  }
}

function httpApi(base, token, cf = false) {
  requireCheck(typeof token === "string" && token.length > 0, "Required API credential missing");
  return async (path, body) => {
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(!cf ? { "X-GitHub-Api-Version": "2022-11-28" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    requireCheck(
      response.ok,
      (cf ? "Cloudflare" : "GitHub") + " API rejected the request (HTTP " + response.status + ")",
    );
    const payload = await response.json();
    if (!cf) return payload;
    requireCheck(payload.success === true, "Cloudflare API did not confirm success");
    return payload.result;
  };
}

async function main(env, mode) {
  const release = parseRelease(env);
  const github = httpApi("https://api.github.com", env.GH_TOKEN);
  if (mode === "plan") {
    await checkMainAndCI(release, github);
    appendFileSync(env.GITHUB_OUTPUT, "environment=" + release.environment + "\n");
    console.log("Plan verified (no Cloudflare access): " + release.worker + " SHA " + release.sha);
    return;
  }
  requireCheck(mode === "promote", "Unrecognized mode");
  await promote(release, {
    github,
    env,
    cloudflare: httpApi("https://api.cloudflare.com/client/v4", env.CLOUDFLARE_API_TOKEN, true),
    upload: (selected, tag, active) => uploadFromCheckout(selected, tag, active, env),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.env, process.argv[2]).catch((error) => {
    console.error(error instanceof Error ? error.message : "Release check failed");
    process.exitCode = 1;
  });

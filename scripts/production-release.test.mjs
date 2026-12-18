import { parseBuildConfig, uploadedFrontendVersion } from "./production-candidate.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRelease, checkMainAndCI, promote, checkHealth } from "./production-release.mjs";

const sha = "a".repeat(40);
const version = "aaaaaaaa-0000-4000-8000-000000000000";
const previous = "bbbbbbbb-0000-4000-8000-000000000000";
const repo = "yakinikuningen2/circle_battle_stage-igonoito";
const initialId = "cccccccc-0000-4000-8000-000000000000";
const releaseId = "dddddddd-0000-4000-8000-000000000000";
const manualId = "eeeeeeee-0000-4000-8000-000000000000";
const deployment = (versionId, percentage = 100, id = initialId) => ({
  deployments: [{ id, versions: [{ version_id: versionId, percentage }] }],
});
function fixture(service = "frontend", options = {}) {
  const env = {
    GITHUB_REPOSITORY: repo,
    GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "15",
    GITHUB_ACTOR_ID: "11",
    GITHUB_TRIGGERING_ACTOR: "one",
    GITHUB_SHA: sha,
    LOGEEK_RELEASE_SERVICE: service,
    LOGEEK_PREVIOUS_VERSION_ID: previous,
    LOGEEK_RELEASE_ENVIRONMENT: "production-" + service,
    LOGEEK_PRODUCTION_DEPLOY_ENABLED: "true",
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    CLOUDFLARE_WORKER_ID: "approved-worker-id",
    ...options.env,
  };
  const release = parseRelease(env);
  const bindings =
    service === "backend"
      ? [
          {
            type: "hyperdrive",
            name: "HYPERDRIVE",
            id: options.badBinding ? "test-value" : "d72a1c79da134a8fa95e0b3c70a352ee",
          },
        ]
      : service === "bot"
        ? [
            {
              type: "service",
              name: "BACKEND",
              service: options.badBinding ? "wrong-worker" : "logeek-backend-staging",
            },
          ]
        : [{ type: "assets", name: "ASSETS" }];
  const writes = [];
  let reads = 0;
  let afterReads = 0;
  let uploadedTag;
  const uploads = [];
  const github = async (path) => {
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: options.main ?? sha } };
    if (path.includes("/actions/workflows/ci.yml/runs?"))
      return {
        workflow_runs: [
          {
            event: "push",
            conclusion: options.ci ?? "success",
            head_sha: sha,
            head_branch: "main",
            head_repository: { full_name: repo },
          },
        ],
      };
    if (path.endsWith("/deployment-branch-policies"))
      return {
        total_count: options.branchCount ?? 1,
        branch_policies: [{ name: options.branch ?? "main", type: "branch" }],
      };
    if (path.endsWith("/approvals"))
      return (
        options.reviews ?? [
          {
            state: "approved",
            user: { id: 12, login: "two" },
            environments: [{ id: 17, name: release.environment }],
          },
        ]
      );
    if (path.endsWith("/environments/" + release.environment))
      return {
        id: 17,
        name: release.environment,
        deployment_branch_policy: { custom_branch_policies: true },
        protection_rules: [
          {
            type: "required_reviewers",
            prevent_self_review: !options.selfReview,
            reviewers: [
              { type: "User", reviewer: { id: 11 } },
              { type: "User", reviewer: { id: 12 } },
            ],
          },
        ],
      };
    throw Error("Unexpected Github fixture request");
  };
  const cloudflare = async (path, body) => {
    if (body) {
      writes.push({ path, body });
      return { id: releaseId };
    }
    if (path.endsWith("/deployments")) {
      if (writes.length) {
        afterReads++;
        return deployment(
          options.readbackFailure ? previous : version,
          100,
          options.outsideWrite && afterReads > 1 ? manualId : releaseId,
        );
      }
      reads++;
      return deployment(
        options.activeDrift && reads > 1 ? version : previous,
        options.split ? 50 : 100,
        options.sameVersionManualDeploy && reads > 1 ? manualId : initialId,
      );
    }
    if (path.endsWith("/workers/approved-worker-id"))
      return {
        name: options.worker ?? release.worker,
        id: env.CLOUDFLARE_WORKER_ID,
      };
    const id = path.endsWith("/versions/latest") ? version : path.split("/").at(-1);
    return {
      id,
      compatibility_date: "2026-03-01",
      bindings: options.drift && id === version ? [] : bindings,
      annotations: { "workers/tag": options.tag ?? uploadedTag },
    };
  };
  return {
    release,
    env,
    github,
    cloudflare,
    writes,
    uploads,
    log() {},
    upload: async (selected, tag) => {
      assert.equal(selected.sha, sha);
      if (options.uploadFailure) throw new Error("candidate upload failed");
      uploadedTag = tag;
      uploads.push(tag);
      return options.invalidReceipt ? previous : version;
    },
    probe: async () => {
      if (options.smokeFailure) throw new Error("HTTP 503");
    },
  };
}

for (const service of ["bot", "backend", "frontend"]) {
  test(service + " writes once to the exact production worker", async () => {
    const ctx = fixture(service);
    await promote(ctx.release, ctx);
    assert.deepEqual(
      ctx.writes.map((r) => r.body),
      [
        {
          strategy: "percentage",
          versions: [{ version_id: version, percentage: 100 }],
        },
      ],
    );
    assert.ok(ctx.writes[0].path.endsWith("/scripts/logeek-" + service + "-staging/deployments"));
  });
}
test("only canonical main manual first attempt can start", () => {
  const ctx = fixture();
  for (const vars of [
    { GITHUB_REF: "refs/heads/topic" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REPOSITORY: "fork/repo" },
    { GITHUB_EVENT_NAME: "push" },
    { LOGEEK_RELEASE_SERVICE: "__proto__" },
    { LOGEEK_PREVIOUS_VERSION_ID: "not-a-uuid" },
  ])
    assert.throws(() => parseRelease({ ...ctx.env, ...vars }));
});
test("plan has no Cloudflare access", async () => {
  const ctx = fixture();
  await checkMainAndCI(ctx.release, ctx.github);
  assert.deepEqual(ctx.writes, []);
});
for (const [name, options, message] of [
  ["disabled", { env: { LOGEEK_PRODUCTION_DEPLOY_ENABLED: "" } }, /authorization/],
  ["wrong branch policy", { branch: "*" }, /only the main/],
  ["multiple branch policies", { branchCount: 2 }, /only the main/],
  ["no approval", { reviews: [] }, /No approval/],
  [
    "self approval",
    {
      reviews: [
        {
          state: "approved",
          user: { id: 11, login: "one" },
          environments: [{ id: 17, name: "production-frontend" }],
        },
      ],
    },
    /No approval/,
  ],
  ["prevention missing", { selfReview: true }, /self-review/],
  ["wrong Worker", { worker: "another" }, /does not match/],
  ["unexpected split", { split: true }, /expected 100%/],
  ["active drift", { activeDrift: true }, /changed during/],
  ["settings drift", { drift: true }, /settings differ/],
  ["CI failed", { ci: "failure" }, /No successful/],
  ["main changed", { main: "other-sha" }, /main moved/],
  ["wrong tag", { tag: "other-sha" }, /latest version/],
]) {
  test(name + " fails before any write", async () => {
    const ctx = fixture("frontend", options);
    await assert.rejects(promote(ctx.release, ctx), message);
    assert.deepEqual(ctx.writes, []);
  });
}
for (const service of ["bot", "backend"]) {
  test(service + " rejects nonproduction bindings even if both versions match", async () => {
    const ctx = fixture(service, { badBinding: true });
    await assert.rejects(promote(ctx.release, ctx), /binding mismatch/);
    assert.deepEqual(ctx.writes, []);
  });
}
test("ambiguous readback does not retry promotion", async () => {
  const ctx = fixture("frontend", { readbackFailure: true });
  await assert.rejects(promote(ctx.release, ctx), /not verified/);
  assert.equal(ctx.writes.length, 1);
});

test("uploaded version must be the candidate from this exact workflow run", async () => {
  const ctx = fixture("frontend");
  await promote(ctx.release, ctx);
  assert.deepEqual(ctx.uploads, ["ci-" + sha + "-15"]);
  assert.equal(ctx.writes[0].body.versions[0].version_id, version);
});
test("failed candidate upload never moves traffic", async () => {
  const ctx = fixture("frontend", { uploadFailure: true });
  await assert.rejects(promote(ctx.release, ctx), /upload failed/);
  assert.deepEqual(ctx.writes, []);
});
test("post-deploy health failure reports the previous version without retry or rollback", async () => {
  const ctx = fixture("frontend", { smokeFailure: true });
  await assert.rejects(
    promote(ctx.release, ctx),
    (e) => e.message.includes(previous) && e.message.includes("health check failed"),
  );
  assert.equal(ctx.writes.length, 1);
});
test("read-only probes check health, CORS and page, and unsigned Bot rejection", async () => {
  let seen = [];
  const request = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push(path);
    if (path === "/health") return Response.json({ ok: true });
    if (path === "/api/posts")
      return Response.json(
        { posts: [] },
        {
          headers: init.headers?.Origin
            ? { "Access-Control-Allow-Origin": init.headers.Origin }
            : {},
        },
      );
    if (path === "/interactions") {
      assert.equal(init.method, "POST");
      assert.equal(init.body, "{}");
      return new Response(null, { status: 401 });
    }
    return new Response("<html>LOG</html>", { headers: { "Content-Type": "text/html" } });
  };
  for (const role of ["backend", "frontend", "bot"]) await checkHealth(role, request);
  assert.deepEqual(seen, ["/health", "/api/posts", "/api/posts", "/", "/interactions"]);
  await assert.rejects(
    checkHealth("frontend", async () => Response.json({ posts: [] })),
    /cannot read/,
  );
  await assert.rejects(
    checkHealth("backend", async () => Response.json({ ok: false })),
    /not ok/,
  );
});

test("a newer candidate not returned by this upload cannot be deployed", async () => {
  const ctx = fixture("frontend", { invalidReceipt: true });
  await assert.rejects(promote(ctx.release, ctx), /latest version/);
  assert.equal(ctx.writes.length, 0);
});
test("candidate settings cannot install hooks, target test services, or include schema migrations", () => {
  const releases = Object.fromEntries(
    ["bot", "backend", "frontend"].map((service) => [service, fixture(service).release]),
  );
  const bot = {
    name: releases.bot.worker,
    main: "src/worker.ts",
    compatibility_date: "2026-03-01",
    services: [{ binding: "BACKEND", service: "logeek-backend-staging" }],
  };
  assert.deepEqual(parseBuildConfig(JSON.stringify(bot), releases.bot), bot);
  for (const change of [
    { build: { command: "anything" } },
    { main: "some-other-file.js" },
    { migrations: [] },
    { services: [{ binding: "BACKEND", service: "logeek-team-test-backend" }] },
  ])
    assert.throws(() => parseBuildConfig(JSON.stringify({ ...bot, ...change }), releases.bot));
  assert.equal(
    uploadedFrontendVersion("Uploaded frontend\nWorker Version ID: " + version + "\n"),
    version,
  );
  assert.throws(() => uploadedFrontendVersion("Current Version ID: " + version));
});

test("Backend DB outage cannot pass the smoke check even when health is ok", async () => {
  const checked = [];
  await assert.rejects(
    checkHealth("backend", async (url) => {
      const path = new URL(url).pathname;
      checked.push(path);
      return path === "/health"
        ? Response.json({ ok: true })
        : Response.json({ message: "unavailable" }, { status: 503 });
    }),
    /work list unavailable/,
  );
  assert.deepEqual(checked, ["/health", "/api/posts"]);
});
test("a new deployment of the same old version stops promotion", async () => {
  const ctx = fixture("backend", { sameVersionManualDeploy: true });
  await assert.rejects(promote(ctx.release, ctx), /changed during preflight/);
  assert.equal(ctx.writes.length, 0);
});
test("a deployment ID change during the probe cannot be reported as successful", async () => {
  const ctx = fixture("frontend", { outsideWrite: true });
  await assert.rejects(promote(ctx.release, ctx), /changed during health checks/);
  assert.equal(ctx.writes.length, 1);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseRelease,
  checkMainAndCI,
  promote,
} from "./production-release.mjs";

const sha = "a".repeat(40);
const version = "aaaaaaaa-0000-4000-8000-000000000000";
const previous = "bbbbbbbb-0000-4000-8000-000000000000";
const repo = "yakinikuningen2/circle_battle_stage-igonoito";
const deployment = (versionId, percentage = 100) => ({
  deployments: [{ versions: [{ version_id: versionId, percentage }] }],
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
    LOGEEK_VERSION_ID: version,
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
            id: options.badBinding
              ? "test-value"
              : "d72a1c79da134a8fa95e0b3c70a352ee",
          },
        ]
      : service === "bot"
        ? [
            {
              type: "service",
              name: "BACKEND",
              service: options.badBinding
                ? "wrong-worker"
                : "logeek-backend-staging",
            },
          ]
        : [{ type: "assets", name: "ASSETS" }];
  const writes = [];
  let reads = 0;
  const github = async (path) => {
    if (path.endsWith("/git/ref/heads/main"))
      return { object: { sha: options.main ?? sha } };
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
      return { id: "fake-deployment" };
    }
    if (path.endsWith("/deployments")) {
      if (writes.length)
        return deployment(options.readbackFailure ? previous : version);
      reads++;
      return deployment(
        options.activeDrift && reads > 1 ? version : previous,
        options.split ? 50 : 100,
      );
    }
    if (path.endsWith("/workers/approved-worker-id"))
      return {
        name: options.worker ?? release.worker,
        id: env.CLOUDFLARE_WORKER_ID,
      };
    const id = path.split("/").at(-1);
    return {
      id,
      compatibility_date: "2026-03-01",
      bindings: options.drift && id === version ? [] : bindings,
      annotations: { "workers/tag": options.tag ?? sha },
    };
  };
  return { release, env, github, cloudflare, writes, log() {} };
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
    assert.ok(
      ctx.writes[0].path.endsWith(
        "/scripts/logeek-" + service + "-staging/deployments",
      ),
    );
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
    { LOGEEK_VERSION_ID: previous },
  ])
    assert.throws(() => parseRelease({ ...ctx.env, ...vars }));
});
test("plan has no Cloudflare access", async () => {
  const ctx = fixture();
  await checkMainAndCI(ctx.release, ctx.github);
  assert.deepEqual(ctx.writes, []);
});
for (const [name, options, message] of [
  [
    "disabled",
    { env: { LOGEEK_PRODUCTION_DEPLOY_ENABLED: "" } },
    /authorization/,
  ],
  ["wrong branch policy", { branch: "*" }, /only the main/],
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
  ["wrong tag", { tag: "other-sha" }, /not tagged/],
]) {
  test(name + " fails before any write", async () => {
    const ctx = fixture("frontend", options);
    await assert.rejects(promote(ctx.release, ctx), message);
    assert.deepEqual(ctx.writes, []);
  });
}
for (const service of ["bot", "backend"]) {
  test(
    service + " rejects nonproduction bindings even if both versions match",
    async () => {
      const ctx = fixture(service, { badBinding: true });
      await assert.rejects(promote(ctx.release, ctx), /binding mismatch/);
      assert.deepEqual(ctx.writes, []);
    },
  );
}
test("ambiguous readback does not retry promotion", async () => {
  const ctx = fixture("frontend", { readbackFailure: true });
  await assert.rejects(promote(ctx.release, ctx), /not verified/);
  assert.equal(ctx.writes.length, 1);
});

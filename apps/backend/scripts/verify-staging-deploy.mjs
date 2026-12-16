import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deployStage, hasBackendChanges, inspectStage } from "./deploy-staging-ci.mjs";

const head = "a".repeat(40);
const tag = "gh-" + head + "-123-1";
const previous = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const candidate = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const first = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const second = "dddddddd-dddd-dddd-dddd-dddddddddddd";

function fixture(diff = {}) {
  let active = previous;
  let latest = previous;
  const info = {
    name: "logeek-backend-staging",
    subdomain: { enabled: true, previews_enabled: false },
    observability: { enabled: true },
    logpush: false,
  };
  const env = {
    HYPERDRIVE: { id: "99db99d2787b41c0a2676d416b4497e6", type: "hyperdrive" },
    POST_BROADCAST_HUB: { type: "durable_object_namespace", class_name: "PostBroadcastHub" },
    INTERNAL_API_SECRET: { type: "secret_text" },
    LOG_WEB_ORIGIN: { text: "https://example.test", type: "plain_text" },
    LOG_AUTH_SESSION_SECRET: { type: "secret_text" },
  };
  const previousData = {
    id: previous,
    compatibility_date: "2026-03-01",
    compatibility_flags: ["nodejs_compat"],
    main_module: "worker.js",
    migration_tag: "v1",
    env,
  };
  const activations = [];
  const uploads = [];
  const notices = [];
  const smokes = [];
  const cloudflare = async (mode, version) => {
    if (mode === "worker") return info;
    if (mode === "deployments")
      return {
        deployments: [
          {
            id: active === previous ? first : second,
            versions: [{ version_id: active, percentage: 100 }],
          },
        ],
      };
    if (mode === "latest")
      return latest === previous
        ? previousData
        : {
            ...previousData,
            id: candidate,
            migration_tag: undefined,
            annotations: { "workers/tag": tag },
            ...diff,
          };
    if (mode === "activate") {
      active = version;
      activations.push(version);
      return {};
    }
    assert.fail("unknown operation");
  };
  const params = {
    cloudflare,
    head,
    tag,
    readMain: async () => head,
    upload: async (value) => {
      latest = candidate;
      uploads.push(value);
    },
    smoke: async () => {
      smokes.push(true);
    },
    report: async (line) => {
      notices.push(line);
    },
  };
  return { info, cloudflare, params, activations, uploads, notices, smokes };
}

describe("Staging Backend CI", () => {
  it("skips docs, frontend and Bot but detects Backend/shared/install inputs", () => {
    assert.equal(
      hasBackendChanges([
        "docs/api/a.md",
        "apps/backend/README.md",
        "apps/frontend/src/example.tsx",
        "apps/bot/src/example.ts",
        ".github/workflows/ci.yml",
      ]),
      false,
    );
    for (const file of [
      "apps/backend/src/worker.ts",
      "apps/backend/wrangler.jsonc",
      "apps/backend/drizzle/a.sql",
      "packages/shared/src/index.ts",
      "pnpm-lock.yaml",
      "patches/package.patch",
      "tsconfig.base.json",
    ])
      assert.equal(hasBackendChanges([file]), true);
  });

  it("uploads and activates only the tagged, reviewed matching candidate", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    await deployStage({ ...f.params, approved: approval });
    assert.deepEqual(f.uploads, [tag]);
    assert.deepEqual(f.activations, [candidate]);
    assert.equal(f.smokes.length, 2);
    assert.ok(f.notices.includes("Previous Staging version: " + previous));
  });

  for (const [label, diff] of Object.entries({
    "binding drift": { env: {} },
    "runtime drift": { compatibility_date: "2026-04-01" },
    "unexpected tag": { annotations: { "workers/tag": "not-ours" } },
  })) {
    it("blocks activation for " + label, async () => {
      const f = fixture(diff);
      const { approval } = await inspectStage(f);
      await assert.rejects(deployStage({ ...f.params, approved: approval }));
      assert.deepEqual(f.activations, []);
    });
  }

  it("doesn't upload if a Staging observation setting drifted", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    f.info.observability.enabled = false;
    await assert.rejects(deployStage({ ...f.params, approved: approval }), /settings changed/);
    assert.deepEqual(f.uploads, []);
  });

  it("checks main again after upload without activating an obsolete commit", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    let checks = 0;
    f.params.readMain = async () => (checks++ === 0 ? head : "b".repeat(40));
    await assert.rejects(deployStage({ ...f.params, approved: approval }), /before activation/);
    assert.deepEqual(f.activations, []);
  });

  it("doesn't upload if main has advanced or another Staging version is already pending", async () => {
    const stale = fixture();
    const { approval } = await inspectStage(stale);
    stale.params.readMain = async () => "b".repeat(40);
    await assert.rejects(deployStage({ ...stale.params, approved: approval }), /superseded/);
    assert.deepEqual(stale.uploads, []);
    const pending = fixture();
    await pending.params.upload("another upload");
    await assert.rejects(deployStage({ ...pending.params, approved: approval }), /not active/);
    assert.deepEqual(pending.uploads, ["another upload"]);
  });
});

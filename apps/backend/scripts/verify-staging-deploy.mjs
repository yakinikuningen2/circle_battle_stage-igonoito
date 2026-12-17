import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  backendChangedSince,
  checkStagingSmoke,
  deployStage,
  hasBackendChanges,
  inspectStage,
  resolveReleaseBase,
} from "./deploy-staging-ci.mjs";

const baseline = "4".repeat(40);
const head = "a".repeat(40);
const nextHead = "b".repeat(40);
const tag = "gh-" + head + "-123-1";
const previous = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const candidate = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const first = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const second = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const nextCandidate = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";

function fixture(diff = {}) {
  let active = previous;
  let latest = previous;
  let currentDeployment = first;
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
    annotations: { "workers/tag": "gh-" + baseline + "-122-1" },
  };
  const versions = new Map([[previous, previousData]]);
  const activations = [];
  const uploads = [];
  const notices = [];
  const smokes = [];
  const treeChecks = [];
  const cloudflare = async (mode, version) => {
    if (mode === "worker") return info;
    if (mode === "deployments")
      return {
        deployments: [
          {
            id: currentDeployment,
            versions: [{ version_id: active, percentage: 100 }],
          },
        ],
      };
    if (mode === "latest") return versions.get(latest);
    if (mode === "activate") {
      active = version;
      currentDeployment = second;
      // Cloudflare only populates the effective migration tag once the version becomes active.
      versions.get(version).migration_tag = "v1";
      activations.push(version);
      return {};
    }
    assert.fail("unknown operation");
  };
  const params = {
    cloudflare,
    head,
    tag,
    backendChangedSince: async () => true,
    verifyReviewedTree: async (value) => {
      treeChecks.push(value);
    },
    readMain: async () => head,
    upload: async (value) => {
      latest = uploads.length === 0 ? candidate : nextCandidate;
      versions.set(latest, {
        ...previousData,
        id: latest,
        migration_tag: undefined,
        annotations: { "workers/tag": value },
        ...diff,
      });
      uploads.push(value);
    },
    smoke: async () => {
      smokes.push(true);
    },
    report: async (line) => {
      notices.push(line);
    },
  };
  const recoverManually = (version) => {
    latest = version;
    active = version;
    currentDeployment = second;
    versions.set(version, { ...previousData, id: version, annotations: {} });
  };
  return {
    info,
    cloudflare,
    params,
    activations,
    uploads,
    notices,
    smokes,
    treeChecks,
    recoverManually,
  };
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

  it("uses real Git history to retain Backend changes across the next docs-only push", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "logeek-staging-history-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const git = (...args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    const save = (file, content, message) => {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      git("add", file);
      git("commit", "-qm", message);
      return git("rev-parse", "HEAD");
    };
    const deployed = save("apps/backend/src/worker.ts", "old", "deployed");
    const backend = save("apps/backend/src/worker.ts", "new", "Backend A");
    const docs = save("docs/api/a.md", "docs", "docs B");
    assert.equal(backendChangedSince(deployed, docs, git), true);
    assert.equal(backendChangedSince(backend, docs, git), false);
    assert.throws(() => backendChangedSince(docs, backend, git), /not an ancestor of main/);
  });

  it("checks changes against the active release, so a docs push after an unreleased Backend push can deploy", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    const history = new Map([
      [head, ["apps/backend/src/worker.ts"]],
      [nextHead, ["docs/api/a.md"]],
    ]);
    const nextTag = "gh-" + nextHead + "-124-1";
    await deployStage({
      ...f.params,
      head: nextHead,
      tag: nextTag,
      approved: approval,
      readMain: async () => nextHead,
      backendChangedSince: async (from, to) => {
        assert.equal(from, baseline);
        assert.equal(to, nextHead);
        assert.equal(hasBackendChanges(history.get(nextHead)), false);
        return hasBackendChanges([...history.get(head), ...history.get(nextHead)]);
      },
    });
    assert.deepEqual(f.uploads, [nextTag]);
    assert.deepEqual(f.activations, [candidate]);
    assert.deepEqual(f.treeChecks, [nextHead]);
  });

  it("does not upload or smoke if the cumulative changes are unrelated", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    await deployStage({
      ...f.params,
      approved: approval,
      backendChangedSince: async (from, to) => {
        assert.deepEqual([from, to], [baseline, head]);
        return hasBackendChanges(["docs/api/a.md", "apps/frontend/src/example.tsx"]);
      },
    });
    assert.deepEqual(f.uploads, []);
    assert.deepEqual(f.treeChecks, []);
    assert.deepEqual(f.activations, []);
    assert.deepEqual(f.smokes, []);
  });

  it("uploads only the reviewed tagged candidate and can reconcile a second successful release", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    await deployStage({ ...f.params, approved: approval });
    const after = await inspectStage(f);
    assert.equal(after.version, candidate);
    assert.equal(after.approval, approval);
    const nextTag = "gh-" + nextHead + "-124-1";
    await deployStage({
      ...f.params,
      head: nextHead,
      readMain: async () => nextHead,
      tag: nextTag,
      approved: approval,
      backendChangedSince: async (from, to) => {
        assert.deepEqual([from, to], [head, nextHead]);
        return true;
      },
    });
    assert.deepEqual(f.uploads, [tag, nextTag]);
    assert.deepEqual(f.activations, [candidate, nextCandidate]);
    assert.equal(f.smokes.length, 4);
    assert.ok(f.notices.includes("Previous Staging version: " + previous));
  });

  for (const [label, diff] of Object.entries({
    "binding drift": { env: {} },
    "runtime drift": { compatibility_date: "2026-04-01" },
    "unexpected tag": { annotations: { "workers/tag": "not-ours" } },
    "pending Durable Object migrations": { migrations: { new_tag: "v2" } },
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
    f.params.readMain = async () => (checks++ < 2 ? head : nextHead);
    await assert.rejects(deployStage({ ...f.params, approved: approval }), /before activation/);
    assert.deepEqual(f.uploads, [tag]);
    assert.deepEqual(f.activations, []);
  });

  it("doesn't upload if main has already advanced", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    f.params.readMain = async () => nextHead;
    await assert.rejects(deployStage({ ...f.params, approved: approval }), /superseded/);
    assert.deepEqual(f.uploads, []);
  });

  it("blocks an orphan or rollback until a newly uploaded known-good version is active and explicitly mapped", async () => {
    const f = fixture();
    const { approval } = await inspectStage(f);
    await f.params.upload("unknown upload");
    await assert.rejects(deployStage({ ...f.params, approved: approval }), /not active/);
    assert.deepEqual(f.activations, []);

    f.recoverManually(second);
    const recovered = await inspectStage(f);
    assert.equal(recovered.version, second);
    await assert.rejects(
      deployStage({
        ...f.params,
        approved: recovered.approval,
        bootstrap: previous + ":" + baseline,
      }),
      /no reviewed bootstrap/,
    );
    await deployStage({
      ...f.params,
      approved: recovered.approval,
      bootstrap: second + ":" + baseline,
      backendChangedSince: async (from, to) => {
        assert.deepEqual([from, to], [baseline, head]);
        return true;
      },
    });
    assert.deepEqual(f.activations, [nextCandidate]);
  });

  it("requires a valid tag or an exact version/commit bootstrap, with no ambiguous suffix", () => {
    assert.equal(resolveReleaseBase({ version: previous, tag }, previous + ":" + baseline), head);
    const active = { version: previous, tag: "manual" };
    assert.equal(resolveReleaseBase(active, previous + ":" + baseline), baseline);
    for (const value of [
      undefined,
      previous + ":" + baseline + ":junk",
      candidate + ":" + baseline,
      previous + ":unknown",
    ])
      assert.throws(() => resolveReleaseBase(active, value), /no reviewed bootstrap/);
  });

  it("smokes API liveness and public DB-backed post response with no credentials or writers", async () => {
    const calls = [];
    await checkStagingSmoke(async (url) => {
      calls.push(url);
      return url.endsWith("/health")
        ? { ok: true }
        : { posts: [{ id: previous, title: "LoGeek", status: "published" }] };
    });
    assert.deepEqual(calls, [
      "https://logeek-backend-staging.ikumi-w0613.workers.dev/health",
      "https://logeek-backend-staging.ikumi-w0613.workers.dev/api/posts",
    ]);
    await checkStagingSmoke(async (url) =>
      url.endsWith("/health") ? { ok: true } : { posts: [] },
    );
  });

  it("does not declare success for a failing or malformed posts API even if health is alive", async () => {
    for (const list of [{ items: [] }, { posts: [{ title: "broken" }] }, new Error("DB error")]) {
      let attempts = 0;
      await assert.rejects(
        checkStagingSmoke(
          async (url) => {
            if (url.endsWith("/health")) return { ok: true };
            attempts++;
            if (list instanceof Error) throw list;
            return list;
          },
          async () => {},
        ),
        /Staging \/health or \/api\/posts failed/,
      );
      assert.equal(attempts, 4);
    }
  });
});

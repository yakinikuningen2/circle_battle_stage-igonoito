import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(BACKEND_ROOT, "drizzle");

const connStr = process.env.LOCAL_PG_TEST_URL;
if (!connStr) {
  console.error("LOCAL_PG_TEST_URL is required (localhost only)");
  process.exit(1);
}
const parsedUrl = new URL(connStr);
if (!["127.0.0.1", "localhost", "::1"].includes(parsedUrl.hostname)) {
  console.error("Refusing non-local PostgreSQL host:", parsedUrl.hostname);
  process.exit(1);
}

const { readGacha, listChallenges } = await import(
  pathToFileURL(path.join(BACKEND_ROOT, "src/services/gacha.ts")).href
);
const { commitPostCreationPhase1, commitPostUpdatePhase1, deletePost } = await import(
  pathToFileURL(path.join(BACKEND_ROOT, "src/services/post-write-service.ts")).href
);

const withDb = async (fn) => {
  const client = new Client({ connectionString: connStr });
  await client.connect();
  const db = drizzle(client);
  try {
    return await fn(db, client);
  } finally {
    await client.end();
  }
};

const files = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();
assert.equal(files.length, 8, `Expected 8 migrations (0000-0007), got ${files.length}`);

await withDb(async (_db, client) => {
  await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  for (const file of files) {
    await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  }
});

const DISCORD_ID = "123456789012345678";
const drawn = await withDb((db) =>
  readGacha(db, DISCORD_ID, {
    action: { type: "draw", level: "easy", previous: null, locked: [] },
    interactionId: "1001",
  }),
);
const started = await withDb((db) =>
  readGacha(db, DISCORD_ID, {
    action: { type: "start", id: drawn.history[0].id, minutes: null },
    interactionId: "1002",
    challenger: { displayName: "Tester", avatar: null },
  }),
);
const challengeId = started.active?.id;
assert.ok(challengeId, "challenge started");

// M-01: wip with challengeId must fail and preserve active challenge
await assert.rejects(
  () =>
    withDb((db) =>
      commitPostCreationPhase1(
        {
          title: "WIP Rejected",
          url: "https://wip-rejected.vercel.app/",
          comment: "",
          status: "wip",
          tags: [],
          authorDiscordId: DISCORD_ID,
          challengeId,
        },
        db,
      ),
    ),
  (err) => err?.statusCode === 400,
);
const stillActive = await withDb((db) => listChallenges(db));
assert.equal(stillActive.length, 1);
assert.equal(stillActive[0].id, challengeId);

// Complete challenge with status=published + Idempotency-Key
const IDEM_KEY = "pg-verify-challenge-key-1";
const created = await withDb((db) =>
  commitPostCreationPhase1(
    {
      title: "Published Challenge Work",
      url: "https://published-challenge.vercel.app/",
      comment: "done",
      status: "published",
      tags: ["TS", "Hono"],
      authorDiscordId: DISCORD_ID,
      challengeId,
    },
    db,
    { idempotencyKey: IDEM_KEY },
  ),
);
assert.equal(created.result.replayed, false);
assert.ok(created.result.post.prompt);
assert.equal((await withDb((db) => listChallenges(db))).length, 0);

// M-02: different challengeId on same key -> 409; same content -> replay
await assert.rejects(
  () =>
    withDb((db) =>
      commitPostCreationPhase1(
        {
          title: "Published Challenge Work",
          url: "https://published-challenge.vercel.app/",
          comment: "done",
          status: "published",
          tags: ["TS", "Hono"],
          authorDiscordId: DISCORD_ID,
          challengeId: crypto.randomUUID(),
        },
        db,
        { idempotencyKey: IDEM_KEY },
      ),
    ),
  (err) => err?.statusCode === 409,
);

const replayed = await withDb((db) =>
  commitPostCreationPhase1(
    {
      title: "Published Challenge Work",
      url: "https://published-challenge.vercel.app/",
      comment: "done",
      status: "published",
      tags: ["TS", "Hono"],
      authorDiscordId: DISCORD_ID,
      challengeId,
    },
    db,
    { idempotencyKey: IDEM_KEY },
  ),
);
assert.equal(replayed.result.replayed, true);
assert.equal(replayed.result.post.id, created.result.post.id);

// Concurrent Idempotency-Key race + normal -> challenge 409
const RACE_KEY = "pg-verify-race-key-1";
const [race1, race2] = await Promise.all([
  withDb((db) =>
    commitPostCreationPhase1(
      {
        title: "Race Normal",
        url: "https://race-normal.vercel.app/",
        comment: "",
        status: "published",
        tags: ["SharedRace", "TS"],
        authorDiscordId: DISCORD_ID,
      },
      db,
      { idempotencyKey: RACE_KEY },
    ),
  ),
  withDb((db) =>
    commitPostCreationPhase1(
      {
        title: "Race Normal",
        url: "https://race-normal.vercel.app/",
        comment: "",
        status: "published",
        tags: ["SharedRace", "TS"],
        authorDiscordId: DISCORD_ID,
      },
      db,
      { idempotencyKey: RACE_KEY },
    ),
  ),
]);
assert.equal(race1.result.post.id, race2.result.post.id);
assert.equal([race1.result.replayed, race2.result.replayed].filter(Boolean).length, 1);

await assert.rejects(
  () =>
    withDb((db) =>
      commitPostCreationPhase1(
        {
          title: "Race Normal",
          url: "https://race-normal.vercel.app/",
          comment: "",
          status: "published",
          tags: ["SharedRace", "TS"],
          authorDiscordId: DISCORD_ID,
          challengeId: crypto.randomUUID(),
        },
        db,
        { idempotencyKey: RACE_KEY },
      ),
    ),
  (err) => err?.statusCode === 409,
);

// Update & Delete regression
const updated = await withDb((db) =>
  commitPostUpdatePhase1(
    created.result.post.id,
    { title: "Updated Work", authorDiscordId: DISCORD_ID },
    db,
  ),
);
assert.equal(updated.post.title, "Updated Work");
await withDb((db) => deletePost(created.result.post.id, { authorDiscordId: DISCORD_ID }, db));
const stateAfterDelete = await withDb((db) => readGacha(db, DISCORD_ID));
assert.equal(stateAfterDelete.completedPostId, null);
assert.equal(stateAfterDelete.history[0].consumed, true);

console.log(JSON.stringify({ ok: true, migrations: files.length }));

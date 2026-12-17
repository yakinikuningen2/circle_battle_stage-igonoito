import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { initializeActivityTestDb, readActivityTestUrl } from "./activity-test-db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, "..");
const MIGRATIONS_DIR = path.join(BACKEND_ROOT, "drizzle");

const connStr = readActivityTestUrl(process.env.LOCAL_PG_TEST_URL);

const { readGacha, listChallenges } = await import(
  pathToFileURL(path.join(BACKEND_ROOT, "src/services/gacha.ts")).href
);
const { commitPostCreationPhase1, commitPostUpdatePhase1, deletePost } = await import(
  pathToFileURL(path.join(BACKEND_ROOT, "src/services/post-write-service.ts")).href
);

const withDb = async (fn) => {
  const client = new Client({ connectionString: connStr, statement_timeout: 10_000 });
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

const migrations = files.map((file) => fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
await withDb((_db, client) => initializeActivityTestDb(client, migrations));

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

// Exact URLs are protected across separate PostgreSQL sessions and new interaction IDs.
const raceInput = (title, url) => ({
  title,
  url,
  comment: "",
  status: "published",
  tags: [],
  authorDiscordId: DISCORD_ID,
});
const assertDuplicateRace = async (url, firstWrite, secondWrite) => {
  const results = await Promise.allSettled([firstWrite, secondWrite]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected?.reason?.statusCode, 409);
  assert.equal(rejected?.reason?.code, "DUPLICATE_POST_URL");
  const matching = await withDb((_db, client) =>
    client.query("SELECT id FROM posts WHERE author_discord_id = $1 AND url = $2", [
      DISCORD_ID,
      url,
    ]),
  );
  assert.equal(matching.rowCount, 1);
};

const duplicateUrl = "https://example.com/duplicate";
await assertDuplicateRace(
  duplicateUrl,
  withDb((db) =>
    commitPostCreationPhase1(raceInput("Keyed create", duplicateUrl), db, {
      idempotencyKey: "pg-verify-url-race-key",
    }),
  ),
  withDb((db) => commitPostCreationPhase1(raceInput("Keyless create", duplicateUrl), db)),
);

const editTarget = await withDb((db) =>
  commitPostCreationPhase1(raceInput("Edit target", "https://example.com/original"), db),
);
const createOrEditUrl = "https://example.com/create-or-edit";
await assertDuplicateRace(
  createOrEditUrl,
  withDb((db) =>
    commitPostUpdatePhase1(
      editTarget.result.post.id,
      { url: createOrEditUrl, authorDiscordId: DISCORD_ID },
      db,
    ),
  ),
  withDb((db) => commitPostCreationPhase1(raceInput("Concurrent create", createOrEditUrl), db)),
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

const { Hono } = await import("hono");
const { createPostsWriteRoutes } = await import(
  pathToFileURL(path.join(BACKEND_ROOT, "src/routes/posts-write.ts")).href
);
const { handleError } = await import(
  pathToFileURL(path.join(BACKEND_ROOT, "src/middleware/error-handler.ts")).href
);
const emittedEvents = [];
let metadataCalls = 0;
const internalApiSecret = "local-test-secret-for-post-verification";
const app = new Hono();
app.onError(handleError);
app.route(
  "/api/posts",
  createPostsWriteRoutes({
    internalApiSecret,
    resolveDbRunner: () => withDb,
    notifyPostEvent: (event) => emittedEvents.push(event),
    extractMetadata: async () => {
      metadataCalls += 1;
      return { tags: [], ogpImageUrl: null };
    },
  }),
);
const newChallenge = async (counter) => {
  const previous = await withDb((db) => readGacha(db, DISCORD_ID));
  const fresh = await withDb((db) =>
    readGacha(db, DISCORD_ID, {
      action: {
        type: "draw",
        level: "easy",
        previous: previous.history[0]?.id ?? null,
        locked: [],
      },
      interactionId: String(counter),
    }),
  );
  const active = await withDb((db) =>
    readGacha(db, DISCORD_ID, {
      action: { type: "start", id: fresh.history[0].id, minutes: null },
      interactionId: String(counter + 1),
      challenger: { displayName: "Tester", avatar: null },
    }),
  );
  assert.ok(active.active);
  return active.active.id;
};
const register = (body, key) =>
  app.request("/api/posts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Internal-Secret": internalApiSecret,
      "Idempotency-Key": key,
    },
    body: JSON.stringify(body),
  });

// An ordinary keyed registration owns the unique idempotency FK. The completion must coexist
// with that original key, retain the old content/metadata, and keep both replays byte-stable.
const existingUrl = "https://example.com/existing-challenge";
const oldInput = {
  ...raceInput("Original work", existingUrl),
  comment: "Original comment",
  tags: ["Original"],
  status: "wip",
};
const oldKey = "pg-existing-work-original";
const pending = await register(oldInput, oldKey);
assert.equal(pending.status, 201);
const originalPost = await pending.json();
const previousMetadataCalls = metadataCalls;
const existingChallengeId = await newChallenge(2000);
const completionInput = {
  ...raceInput("Do not overwrite", existingUrl),
  comment: "Do not overwrite",
  tags: ["Ignored"],
  challengeId: existingChallengeId,
};
const completionKey = "pg-existing-work-complete";
const blocked = await register(completionInput, completionKey);
assert.equal(blocked.status, 409);
assert.equal((await blocked.json()).error.code, "CHALLENGE_POST_NOT_PUBLISHED");
assert.equal((await withDb((db) => readGacha(db, DISCORD_ID))).active.id, existingChallengeId);

await withDb((db) =>
  commitPostUpdatePhase1(originalPost.id, { status: "published", authorDiscordId: DISCORD_ID }, db),
);
emittedEvents.length = 0;
// Same-URL edit obtains the same advisory-before-row sequence. Two completion attempts with the
// same key must not deadlock and must return one initial response and one replay.
const [finish, contender] = await Promise.all([
  register(completionInput, completionKey),
  register(completionInput, completionKey),
  withDb((db) =>
    commitPostUpdatePhase1(originalPost.id, { url: existingUrl, authorDiscordId: DISCORD_ID }, db),
  ),
]);
assert.equal(finish.status, 201);
assert.equal(contender.status, 201);
assert.equal(
  [finish, contender].filter((response) => response.headers.get("Idempotency-Replayed") === "true")
    .length,
  1,
);
const completed = await finish.json();
assert.deepEqual(await contender.json(), completed);
assert.equal(completed.id, originalPost.id);
assert.equal(completed.title, originalPost.title);
assert.equal(completed.url, originalPost.url);
assert.equal(completed.comment, originalPost.comment);
assert.deepEqual(completed.tags, originalPost.tags);
assert.equal(completed.completedExistingPost, true);
assert.ok(completed.prompt);
assert.equal((await withDb((db) => readGacha(db, DISCORD_ID))).completedPostId, originalPost.id);
assert.equal(metadataCalls, previousMetadataCalls);
assert.equal(emittedEvents.filter((event) => event.type === "post.updated").length, 1);
assert.equal(
  emittedEvents.some((event) => event.type === "post.created"),
  false,
);
assert.ok(emittedEvents.some((event) => event.type === "challenges.changed"));
const updateEvent = emittedEvents.find((event) => event.type === "post.updated");
assert.equal(updateEvent.post.completedExistingPost, undefined);
assert.equal(updateEvent.post.id, originalPost.id);

const replayOriginal = await register(oldInput, oldKey);
assert.equal(replayOriginal.status, 201);
assert.equal(replayOriginal.headers.get("Idempotency-Replayed"), "true");
assert.deepEqual(await replayOriginal.json(), originalPost);
const matchingPosts = await withDb((_db, client) =>
  client.query("SELECT id FROM posts WHERE author_discord_id = $1 AND url = $2", [
    DISCORD_ID,
    existingUrl,
  ]),
);
assert.equal(matchingPosts.rowCount, 1);

const linkedChallengeId = await newChallenge(2002);
const alreadyLinked = await register(
  { ...completionInput, challengeId: linkedChallengeId },
  "pg-existing-work-linked",
);
assert.equal(alreadyLinked.status, 409);
assert.equal((await alreadyLinked.json()).error.code, "DUPLICATE_POST_URL");
const ambiguousUrl = "https://example.com/historical-work";
await withDb((_db, client) =>
  client.query(
    "INSERT INTO posts (title, url, status, author_discord_id) VALUES ('a', $1, 'published', $2), ('b', $1, 'published', $2)",
    [ambiguousUrl, DISCORD_ID],
  ),
);
const ambiguous = await register(
  { ...completionInput, url: ambiguousUrl, challengeId: linkedChallengeId },
  "pg-existing-work-ambiguous",
);
assert.equal(ambiguous.status, 409);
assert.equal((await ambiguous.json()).error.code, "DUPLICATE_POST_URL");
assert.equal((await withDb((db) => readGacha(db, DISCORD_ID))).active.id, linkedChallengeId);
await withDb((db) => deletePost(originalPost.id, { authorDiscordId: DISCORD_ID }, db));
const deletedReplay = await register(completionInput, completionKey);
assert.equal(deletedReplay.status, 409);
assert.equal((await deletedReplay.json()).error.code, "CONFLICT");

console.log(JSON.stringify({ ok: true, migrations: files.length }));

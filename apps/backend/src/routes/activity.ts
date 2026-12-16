import { challengerSchema, discordIdSchema, gachaActionSchema } from "@logeek/shared";
import { notifyPostEventBestEffort } from "../realtime/post-events";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import { readGacha, listChallenges, challengeAvatar } from "../services/gacha";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

const member = z.object({ discordId: discordIdSchema }).strict();

const gachaInput = z.union([
  member,
  member.extend({
    action: gachaActionSchema,
    interactionId: discordIdSchema,
    challenger: challengerSchema.optional(),
  }),
]);
export function publishChallenges(c: Pick<Context<BackendAppEnv>, "env" | "executionCtx">) {
  let waitUntil;
  try {
    waitUntil = c.executionCtx.waitUntil.bind(c.executionCtx);
  } catch {
    /* Node has no execution context */
  }
  notifyPostEventBestEffort({
    hubNamespace: c.env?.POST_BROADCAST_HUB,
    waitUntil,
    event: {
      type: "challenges.changed",
      eventId: crypto.randomUUID(),
      occurredAt: new Date().toISOString(),
    },
  });
}

export function createActivityRoutes(
  envReader: RuntimeEnvReader,
  resolve?: (env: BackendBindings | undefined) => DbRunner,
) {
  const routes = new Hono<BackendAppEnv>();
  const run = (c: Context<BackendAppEnv>) => (resolve ? resolve(c.env) : runWithNodeDb);
  const auth = createInternalAuthMiddleware({ envReader });

  routes.use("/activity/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  routes.get("/activity/challenges", async (c) => c.json(await run(c)(listChallenges)));
  routes.get("/activity/challenges/:id/avatar", async (c) => {
    const id = validateInput(z.string().uuid(), c.req.param("id"));
    const url = await run(c)((db) => challengeAvatar(db, id));
    if (!url) return c.notFound();
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(4000) });
      if (res.ok && res.body && res.headers.get("Content-Type")?.split(";")[0] === "image/png")
        return c.body(res.body, 200, {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=60",
          "X-Content-Type-Options": "nosniff",
        });
    } catch {
      /* The gallery falls back to initials. */
    }
    return c.notFound();
  });
  routes.post("/internal/activity/gacha", auth, async (c) => {
    const input = validateInput(gachaInput, await parseJsonBody(c));
    c.header("Cache-Control", "private, no-store");
    const mutation = "action" in input ? input : undefined;
    const state = await run(c)((db) => readGacha(db, input.discordId, mutation));
    if (mutation?.action.type === "start" || mutation?.action.type === "retire")
      publishChallenges(c);
    return c.json(state);
  });
  return routes;
}

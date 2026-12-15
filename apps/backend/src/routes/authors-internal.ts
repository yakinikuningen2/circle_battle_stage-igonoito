import { authorProfileQueryInputSchema, upsertAuthorProfileInputSchema } from "@logeek/shared";
import { Hono } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import {
  createAuthorService,
  createDrizzleAuthorRepository,
  type AuthorService,
} from "../services/author-service";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface AuthorsInternalRouteDeps {
  authorService?: AuthorService;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret">;
}

/**
 * Discord Bot から本人の作者プロフィールを参照・登録・更新するための認証付き内部 API。
 * Discord ID は JSON ボディのみで受け取り、レスポンスへ一切露出させない。
 */
export const createAuthorsInternalRoutes = (
  deps: AuthorsInternalRouteDeps = {},
): Hono<BackendAppEnv> => {
  const routes = new Hono<BackendAppEnv>();
  const internalAuth = createInternalAuthMiddleware({
    expectedSecret: deps.internalApiSecret,
    envReader: deps.envReader,
  });

  routes.post("/me", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(authorProfileQueryInputSchema, rawBody);

    if (deps.authorService) {
      const payload = await deps.authorService.getProfileByDiscordUserId(input.discordUserId);
      return c.json(payload, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const payload = await runWithDb((db) =>
      createAuthorService(createDrizzleAuthorRepository(() => db)).getProfileByDiscordUserId(
        input.discordUserId,
      ),
    );
    return c.json(payload, 200);
  });

  routes.put("/me", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(upsertAuthorProfileInputSchema, rawBody);

    if (deps.authorService) {
      const profile = await deps.authorService.upsertProfile(input);
      return c.json(profile, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const profile = await runWithDb((db) =>
      createAuthorService(createDrizzleAuthorRepository(() => db)).upsertProfile(input),
    );
    return c.json(profile, 200);
  });

  return routes;
};

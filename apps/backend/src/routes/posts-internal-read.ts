import { authorPostsQueryInputSchema, postIdSchema } from "@logeek/shared";
import { Hono } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import {
  createDrizzlePostReadRepository,
  createPostReadService,
  type AuthorPostReadService,
} from "../services/post-read-service";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface PostsInternalReadRouteDeps {
  authorPostReadService?: AuthorPostReadService;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret">;
}

/**
 * Bot 等の内部クライアント向けに本人の作品一覧・所有作品詳細を返す認証付き内部 API。
 * 公開 GET /api/posts へ Discord ID を追加せず、サーバー側で所有者を検証する。
 */
export const createPostsInternalReadRoutes = (
  deps: PostsInternalReadRouteDeps = {},
): Hono<BackendAppEnv> => {
  const routes = new Hono<BackendAppEnv>();
  const internalAuth = createInternalAuthMiddleware({
    expectedSecret: deps.internalApiSecret,
    envReader: deps.envReader,
  });

  routes.post("/mine", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(authorPostsQueryInputSchema, rawBody);

    if (deps.authorPostReadService) {
      const payload = await deps.authorPostReadService.listPostsByAuthor(
        input.authorDiscordId,
        input.limit,
      );
      return c.json(payload, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const payload = await runWithDb((db) =>
      createPostReadService(createDrizzlePostReadRepository(() => db)).listPostsByAuthor(
        input.authorDiscordId,
        input.limit,
      ),
    );
    return c.json(payload, 200);
  });

  routes.post("/:id/owned", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id")).toLowerCase();
    const rawBody = await parseJsonBody(c);
    const input = validateInput(authorPostsQueryInputSchema, rawBody);

    if (deps.authorPostReadService) {
      const post = await deps.authorPostReadService.getOwnedPostById(id, input.authorDiscordId);
      return c.json(post, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const post = await runWithDb((db) =>
      createPostReadService(createDrizzlePostReadRepository(() => db)).getOwnedPostById(
        id,
        input.authorDiscordId,
      ),
    );
    return c.json(post, 200);
  });

  return routes;
};

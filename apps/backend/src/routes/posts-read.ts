import { postIdSchema } from "@logeek/shared";
import { Hono } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import {
  createDrizzlePostReadRepository,
  createPostReadService,
  type PostReadService,
} from "../services/post-read-service";
import type { BackendAppEnv, BackendBindings } from "../types/bindings";
import { validateInput } from "../utils/validate-input";

export interface PostsReadRouteDeps {
  postReadService?: PostReadService;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
}

export const createPostsReadRoutes = (
  readServiceOrDeps?: PostReadService | PostsReadRouteDeps,
): Hono<BackendAppEnv> => {
  const deps: PostsReadRouteDeps =
    readServiceOrDeps && "listPosts" in readServiceOrDeps
      ? { postReadService: readServiceOrDeps }
      : (readServiceOrDeps ?? {});
  const routes = new Hono<BackendAppEnv>();

  routes.get("/", async (c) => {
    if (deps.postReadService) {
      const payload = await deps.postReadService.listPosts();
      return c.json(payload, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const payload = await runWithDb((db) =>
      createPostReadService(createDrizzlePostReadRepository(() => db)).listPosts(),
    );
    return c.json(payload, 200);
  });

  routes.get("/:id", async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id")).toLowerCase();
    if (deps.postReadService?.getPublicPostById) {
      return c.json(await deps.postReadService.getPublicPostById(id), 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const post = await runWithDb((db) =>
      createPostReadService(createDrizzlePostReadRepository(() => db)).getPublicPostById(id),
    );
    return c.json(post, 200);
  });

  return routes;
};

export const postsReadRoutes = createPostsReadRoutes();

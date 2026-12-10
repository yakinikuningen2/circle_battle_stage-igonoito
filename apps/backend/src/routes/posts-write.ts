import {
  createPostInputSchema,
  deletePostInputSchema,
  postIdSchema,
  updatePostInputSchema,
} from "@logeek/shared";
import { Hono } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import {
  createPost,
  deletePost,
  updatePost,
  type CreatePostFn,
  type DeletePostFn,
  type UpdatePostFn,
} from "../services/post-write-service";
import type { BackendAppEnv, BackendBindings, RuntimeEnvReader } from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface PostsWriteRouteDeps {
  createPost?: CreatePostFn;
  updatePost?: UpdatePostFn;
  deletePost?: DeletePostFn;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret">;
}

export const createPostsWriteRoutes = (deps: PostsWriteRouteDeps = {}): Hono<BackendAppEnv> => {
  const routes = new Hono<BackendAppEnv>();
  const internalAuth = createInternalAuthMiddleware({
    expectedSecret: deps.internalApiSecret,
    envReader: deps.envReader,
  });

  // 公開 GET ルートに影響しないよう書き込みメソッドのみに内部認証を適用する
  routes.post("/", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const created = deps.createPost
      ? await deps.createPost(input)
      : await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
          createPost(input, db),
        );
    return c.json(created, 201);
  });

  routes.patch("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const updated = deps.updatePost
      ? await deps.updatePost(id, input)
      : await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
          updatePost(id, input, db),
        );
    return c.json(updated, 200);
  });

  routes.delete("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    if (deps.deletePost) {
      await deps.deletePost(id, input);
    } else {
      await (deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb)((db) =>
        deletePost(id, input, db),
      );
    }
    return c.body(null, 204);
  });

  return routes;
};

export const postsWriteRoutes = createPostsWriteRoutes();

import { createPostInputSchema } from "@logeek/shared";
import { Hono } from "hono";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import { createPost, type CreatePostFn } from "../services/post-write-service";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface PostsWriteRouteDeps {
  createPost?: CreatePostFn;
  internalApiSecret?: string;
}

export const createPostsWriteRoutes = (deps: PostsWriteRouteDeps = {}): Hono => {
  const routes = new Hono();
  const createPostHandler: CreatePostFn = deps.createPost ?? ((input) => createPost(input));

  // 将来同じ /api/posts に公開 GET ルートが共存しても影響しないよう POST のみに認証を適用する
  routes.post("/", createInternalAuthMiddleware(deps.internalApiSecret), async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const created = await createPostHandler(input);
    return c.json(created, 201);
  });

  return routes;
};

export const postsWriteRoutes = createPostsWriteRoutes();

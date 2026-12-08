import {
  createPostInputSchema,
  deletePostInputSchema,
  postIdSchema,
  updatePostInputSchema,
} from "@logeek/shared";
import { Hono } from "hono";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import {
  createPost,
  deletePost,
  updatePost,
  type CreatePostFn,
  type DeletePostFn,
  type UpdatePostFn,
} from "../services/post-write-service";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface PostsWriteRouteDeps {
  createPost?: CreatePostFn;
  updatePost?: UpdatePostFn;
  deletePost?: DeletePostFn;
  internalApiSecret?: string;
}

export const createPostsWriteRoutes = (deps: PostsWriteRouteDeps = {}): Hono => {
  const routes = new Hono();
  const internalAuth = createInternalAuthMiddleware(deps.internalApiSecret);
  const createPostHandler: CreatePostFn = deps.createPost ?? ((input) => createPost(input));
  const updatePostHandler: UpdatePostFn = deps.updatePost ?? ((id, input) => updatePost(id, input));
  const deletePostHandler: DeletePostFn = deps.deletePost ?? ((id, input) => deletePost(id, input));

  // 公開 GET ルートに影響しないよう書き込みメソッドのみに内部認証を適用する
  routes.post("/", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(createPostInputSchema, rawBody);
    const created = await createPostHandler(input);
    return c.json(created, 201);
  });

  routes.patch("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(updatePostInputSchema, rawBody);
    const updated = await updatePostHandler(id, input);
    return c.json(updated, 200);
  });

  routes.delete("/:id", internalAuth, async (c) => {
    const id = validateInput(postIdSchema, c.req.param("id"));
    const rawBody = await parseJsonBody(c);
    const input = validateInput(deletePostInputSchema, rawBody);
    await deletePostHandler(id, input);
    return c.body(null, 204);
  });

  return routes;
};

export const postsWriteRoutes = createPostsWriteRoutes();

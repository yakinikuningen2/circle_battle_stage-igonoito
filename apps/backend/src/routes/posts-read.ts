import { Hono } from "hono";
import { defaultPostReadService, type PostReadService } from "../services/post-read-service";

export const createPostsReadRoutes = (
  readService: PostReadService = defaultPostReadService,
): Hono => {
  const routes = new Hono();

  routes.get("/", async (c) => {
    const payload = await readService.listPosts();
    return c.json(payload, 200);
  });

  return routes;
};

export const postsReadRoutes = createPostsReadRoutes();

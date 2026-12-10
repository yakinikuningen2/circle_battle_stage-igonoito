import { Hono } from "hono";
import { createCorsMiddleware } from "./middleware/cors";
import { handleError, handleNotFound } from "./middleware/error-handler";
import { healthRoutes } from "./routes/health";
import { createGraphRoutes } from "./routes/graph";
import { createPostsReadRoutes } from "./routes/posts-read";
import { postsWriteRoutes } from "./routes/posts-write";
import type { GraphService } from "./services/graph-service";
import type { PostReadService } from "./services/post-read-service";

export interface AppDependencies {
  postReadService?: PostReadService;
  graphService?: GraphService;
}

export const createApp = (deps?: AppDependencies): Hono => {
  const app = new Hono();

  app.use("*", createCorsMiddleware());
  app.onError(handleError);
  app.notFound(handleNotFound);

  // 各機能ルートは src/routes/ に分割し、ここでマウントする
  app.route("/health", healthRoutes);
  app.route("/api/posts", createPostsReadRoutes(deps?.postReadService));
  app.route("/api/posts", postsWriteRoutes);
  app.route("/api/graph", createGraphRoutes(deps?.graphService));

  return app;
};

export const app = createApp();

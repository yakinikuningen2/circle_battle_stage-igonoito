import { Hono } from "hono";
import { createCorsMiddleware } from "./middleware/cors";
import { handleError, handleNotFound } from "./middleware/error-handler";
import { healthRoutes } from "./routes/health";
import { postsWriteRoutes } from "./routes/posts-write";

export const createApp = (): Hono => {
  const app = new Hono();

  app.use("*", createCorsMiddleware());
  app.onError(handleError);
  app.notFound(handleNotFound);

  // 各機能ルートは src/routes/ に分割し、ここでマウントする
  app.route("/health", healthRoutes);
  app.route("/api/posts", postsWriteRoutes);

  return app;
};

export const app = createApp();

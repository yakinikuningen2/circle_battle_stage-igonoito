import { Hono } from "hono";
import type { DbRunner } from "./db/client";
import { createCorsMiddleware } from "./middleware/cors";
import { handleError, handleNotFound } from "./middleware/error-handler";
import { healthRoutes } from "./routes/health";
import { createGraphRoutes } from "./routes/graph";
import { createPostsReadRoutes } from "./routes/posts-read";
import { createPostsWriteRoutes, type PostsWriteRouteDeps } from "./routes/posts-write";
import type { GraphService } from "./services/graph-service";
import type { PostReadService } from "./services/post-read-service";
import {
  nodeRuntimeEnvReader,
  type BackendAppEnv,
  type BackendBindings,
  type RuntimeEnvReader,
} from "./types/bindings";

export interface AppDependencies {
  postReadService?: PostReadService;
  graphService?: GraphService;
  postsWrite?: PostsWriteRouteDeps;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: RuntimeEnvReader;
}

export const createApp = (deps?: AppDependencies): Hono<BackendAppEnv> => {
  const app = new Hono<BackendAppEnv>();
  const envReader = deps?.envReader ?? nodeRuntimeEnvReader;

  app.use("*", createCorsMiddleware({ envReader }));
  app.onError(handleError);
  app.notFound(handleNotFound);

  // 各機能ルートは src/routes/ に分割し、ここでマウントする
  app.route("/health", healthRoutes);
  app.route(
    "/api/posts",
    createPostsReadRoutes({
      postReadService: deps?.postReadService,
      resolveDbRunner: deps?.resolveDbRunner,
    }),
  );
  app.route(
    "/api/posts",
    createPostsWriteRoutes({
      ...deps?.postsWrite,
      resolveDbRunner: deps?.postsWrite?.resolveDbRunner ?? deps?.resolveDbRunner,
      envReader: deps?.postsWrite?.envReader ?? envReader,
    }),
  );
  app.route(
    "/api/graph",
    createGraphRoutes({
      graphService: deps?.graphService,
      resolveDbRunner: deps?.resolveDbRunner,
    }),
  );

  return app;
};

export const app = createApp();

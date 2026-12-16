import { POST_EVENTS_WS_PATH } from "@logeek/shared";
import { Hono } from "hono";
import type { DbRunner } from "./db/client";
import { createCorsMiddleware } from "./middleware/cors";
import { handleError, handleNotFound } from "./middleware/error-handler";
import {
  createAuthorsInternalRoutes,
  type AuthorsInternalRouteDeps,
} from "./routes/authors-internal";
import { createEventsRoutes, type EventsRouteDeps } from "./routes/events";
import { healthRoutes } from "./routes/health";
import { createActivityRoutes } from "./routes/activity";
import { createDiscordAuthRoutes } from "./routes/auth";
import { createWebGachaRoutes } from "./routes/web-gacha";
import { createGraphRoutes } from "./routes/graph";
import {
  createPostsInternalReadRoutes,
  type PostsInternalReadRouteDeps,
} from "./routes/posts-internal-read";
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
  postsInternalRead?: PostsInternalReadRouteDeps;
  authorsInternal?: AuthorsInternalRouteDeps;
  postsWrite?: PostsWriteRouteDeps;
  events?: EventsRouteDeps;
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
    "/api/auth",
    createDiscordAuthRoutes(envReader, {
      read: deps?.postsInternalRead?.authorPostReadService,
      resolveDbRunner: deps?.postsInternalRead?.resolveDbRunner ?? deps?.resolveDbRunner,
      write: {
        ...deps?.postsWrite,
        resolveDbRunner: deps?.postsWrite?.resolveDbRunner ?? deps?.resolveDbRunner,
        envReader: deps?.postsWrite?.envReader ?? envReader,
      },
    }),
  );
  app.route("/api", createActivityRoutes(envReader, deps?.resolveDbRunner));
  app.route("/api/auth/gacha", createWebGachaRoutes(envReader, deps?.resolveDbRunner));
  app.route(
    "/api/posts",
    createPostsReadRoutes({
      postReadService: deps?.postReadService,
      resolveDbRunner: deps?.resolveDbRunner,
    }),
  );
  app.route(
    "/api/internal/posts",
    createPostsInternalReadRoutes({
      ...deps?.postsInternalRead,
      resolveDbRunner: deps?.postsInternalRead?.resolveDbRunner ?? deps?.resolveDbRunner,
      envReader: deps?.postsInternalRead?.envReader ?? envReader,
    }),
  );
  app.route(
    "/api/internal/authors",
    createAuthorsInternalRoutes({
      ...deps?.authorsInternal,
      resolveDbRunner: deps?.authorsInternal?.resolveDbRunner ?? deps?.resolveDbRunner,
      envReader: deps?.authorsInternal?.envReader ?? envReader,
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
  app.route(
    POST_EVENTS_WS_PATH,
    createEventsRoutes({
      ...deps?.events,
      envReader: deps?.events?.envReader ?? envReader,
    }),
  );

  return app;
};

export const app = createApp();

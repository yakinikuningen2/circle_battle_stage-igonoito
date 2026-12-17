import { authorProfileQueryInputSchema, upsertAuthorProfileInputSchema } from "@logeek/shared";
import { Hono, type Context } from "hono";
import { runWithNodeDb, type DbRunner } from "../db/client";
import { createInternalAuthMiddleware } from "../middleware/internal-auth";
import { buildPostDiffEvent, notifyPostEventBestEffort } from "../realtime/post-events";
import {
  refreshAuthorGithubTags,
  type AuthorGithubTagRefreshRequest,
} from "../services/author-github-tag-refresh";
import {
  createAuthorService,
  createDrizzleAuthorRepository,
  saveAuthorProfileForTagLookup,
  type AuthorService,
} from "../services/author-service";
import {
  nodeRuntimeEnvReader,
  type BackendAppEnv,
  type BackendBindings,
  type RuntimeEnvReader,
} from "../types/bindings";
import { parseJsonBody } from "../utils/parse-json-body";
import { validateInput } from "../utils/validate-input";

export interface AuthorsInternalRouteDeps {
  authorService?: AuthorService;
  internalApiSecret?: string;
  resolveDbRunner?: (env: BackendBindings | undefined) => DbRunner;
  envReader?: Pick<RuntimeEnvReader, "getInternalApiSecret" | "getGithubToken">;
  refreshGithubTags?: (request: AuthorGithubTagRefreshRequest) => Promise<void>;
}

const keepRunning = (c: Context<BackendAppEnv>, task: Promise<void>): void => {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // Node.js のプロセスではリクエスト応答後も非同期処理を継続できる。
    void task;
  }
};

/**
 * Discord Bot から本人の作者プロフィールを参照・登録・更新するための認証付き内部 API。
 * Discord ID は JSON ボディのみで受け取り、レスポンスへ一切露出させない。
 */
export const createAuthorsInternalRoutes = (
  deps: AuthorsInternalRouteDeps = {},
): Hono<BackendAppEnv> => {
  const routes = new Hono<BackendAppEnv>();
  const internalAuth = createInternalAuthMiddleware({
    expectedSecret: deps.internalApiSecret,
    envReader: deps.envReader,
  });

  routes.post("/me", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(authorProfileQueryInputSchema, rawBody);

    if (deps.authorService) {
      const payload = await deps.authorService.getProfileByDiscordUserId(input.discordUserId);
      return c.json(payload, 200);
    }

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const payload = await runWithDb((db) =>
      createAuthorService(createDrizzleAuthorRepository(() => db)).getProfileByDiscordUserId(
        input.discordUserId,
      ),
    );
    return c.json(payload, 200);
  });

  routes.put("/me", internalAuth, async (c) => {
    const rawBody = await parseJsonBody(c);
    const input = validateInput(upsertAuthorProfileInputSchema, rawBody);

    const runWithDb = deps.resolveDbRunner ? deps.resolveDbRunner(c.env) : runWithNodeDb;
    const authorService = deps.authorService;
    const { profile, githubChanged } = authorService
      ? await (async () => {
          const previous = input.githubUsername
            ? await authorService.getProfileByDiscordUserId(input.discordUserId)
            : null;
          const profile = await authorService.upsertProfile(input);
          return {
            profile,
            githubChanged:
              profile.githubUsername !== null &&
              profile.githubUsername.toLowerCase() !==
                previous?.profile?.githubUsername?.toLowerCase(),
          };
        })()
      : await runWithDb((db) => saveAuthorProfileForTagLookup(input, db));

    if (githubChanged && profile.githubUsername && profile.postCount > 0) {
      const request = { discordUserId: input.discordUserId, username: profile.githubUsername };
      const refresh =
        deps.refreshGithubTags ??
        (!authorService
          ? (request: AuthorGithubTagRefreshRequest) =>
              refreshAuthorGithubTags(request, runWithDb, {
                githubToken: (deps.envReader ?? nodeRuntimeEnvReader).getGithubToken?.(c.env),
                onPostUpdated: (post) =>
                  notifyPostEventBestEffort({
                    hubNamespace: c.env?.POST_BROADCAST_HUB,
                    event: buildPostDiffEvent({ type: "post.updated", post }),
                    waitUntil: (task) => c.executionCtx.waitUntil(task),
                  }),
              })
          : undefined);
      if (refresh) {
        const task = Promise.resolve()
          .then(() => refresh(request))
          .catch((error: unknown) => {
            console.warn("Failed to supplement GitHub tags after profile save", {
              name: error instanceof Error ? error.name : "UnknownError",
            });
          });
        keepRunning(c, task);
      }
    }

    return c.json(profile, 200);
  });

  return routes;
};

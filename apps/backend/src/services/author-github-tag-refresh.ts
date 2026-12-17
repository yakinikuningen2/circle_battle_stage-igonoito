import type { PostResponse } from "@logeek/shared";
import { desc, eq } from "drizzle-orm";
import type { DbRunner } from "../db/client";
import { posts } from "../db/schema";
import { createAuthorRepositoryTagLookup } from "./metadata-extractor";
import { applyExtractedMetadataToPost } from "./post-write-service";

const CONCURRENCY = 4;
// Workers の応答後に確保できる時間内に外部取得を終え、DB 反映用の余裕を残す。
const EXTERNAL_FETCH_BUDGET_MS = 20_000;

export interface AuthorGithubTagRefreshRequest {
  discordUserId: string;
  username: string;
}

interface RefreshOptions {
  githubToken?: string;
  createTagLookup?: typeof createAuthorRepositoryTagLookup;
  onPostUpdated?: (post: PostResponse) => void;
}

export async function refreshAuthorGithubTags(
  request: AuthorGithubTagRefreshRequest,
  runWithDb: DbRunner,
  options: RefreshOptions = {},
): Promise<void> {
  const deadlineMs = Date.now() + EXTERNAL_FETCH_BUDGET_MS;
  const candidates = await runWithDb((db) =>
    db
      .select({ id: posts.id, url: posts.url, tagVersion: posts.tagVersion })
      .from(posts)
      .where(eq(posts.authorDiscordId, request.discordUserId))
      .orderBy(desc(posts.createdAt)),
  );
  if (candidates.length === 0 || Date.now() >= deadlineMs) return;

  const createTagLookup = options.createTagLookup ?? createAuthorRepositoryTagLookup;
  const lookupTags = await createTagLookup(request.username, {
    githubToken: options.githubToken,
    deadlineMs,
  });

  let nextIndex = 0;
  const work = async () => {
    while (Date.now() < deadlineMs) {
      const post = candidates[nextIndex++];
      if (!post) return;

      try {
        const tags = await lookupTags(post.url);
        if (tags.length === 0) continue;
        // GitHub だけでは Website 由来の情報を再検証できないため補完に限定する。
        const updated = await runWithDb((db) =>
          applyExtractedMetadataToPost(
            post.id,
            { tags, ogpImageUrl: null, preserveExistingAutoTags: true },
            db,
            {
              expectedUrl: post.url,
              expectedTagVersion: post.tagVersion,
              expectedAuthorGitHub: request,
            },
          ),
        );
        if (updated) options.onPostUpdated?.(updated);
      } catch (error: unknown) {
        console.warn("Failed to supplement GitHub tags on an existing post", {
          name: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(candidates.length, CONCURRENCY) }, work));
}

import { postDiffEventSchema, type PostDiffEvent, type PostResponse } from "@logeek/shared";
import type { PostBroadcastHubNamespace } from "../types/bindings";

export const GLOBAL_BROADCAST_HUB_NAME = "global";

export type PostDiffEventInput =
  | { type: "post.created"; completedChallengeId?: string; post: PostResponse }
  | { type: "post.updated"; post: PostResponse }
  | { type: "challenges.changed" }
  | { type: "post.deleted"; postId: string };

/**
 * 差分イベントを構築し、postDiffEventSchema で検証して非公開フィールドの混入を構造上防ぐ。
 */
export const buildPostDiffEvent = (input: PostDiffEventInput): PostDiffEvent => {
  const base = {
    eventId: crypto.randomUUID(),
    occurredAt: new Date().toISOString(),
  };

  if (input.type === "challenges.changed") return { ...base, type: input.type, resyncPosts: true };
  if (input.type === "post.deleted") {
    return postDiffEventSchema.parse({
      ...base,
      type: "post.deleted",
      postId: input.postId.toLowerCase(),
    });
  }

  return postDiffEventSchema.parse({
    ...base,
    type: input.type,
    post: input.post,
    ...(input.type === "post.created" && input.completedChallengeId
      ? { completedChallengeId: input.completedChallengeId }
      : {}),
  });
};

export interface NotifyPostEventParams {
  hubNamespace: PostBroadcastHubNamespace | undefined;
  event: PostDiffEvent;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * DB コミット完了後に呼び出すベストエフォート配信ヘルパ。
 * Node.js / Workers の両環境から安全に参照できるよう cloudflare:workers に依存しない。
 */
export const notifyPostEventBestEffort = (params: NotifyPostEventParams): void => {
  const { hubNamespace, event, waitUntil } = params;
  if (!hubNamespace) {
    return;
  }

  const task = (async () => {
    try {
      const safeEvent = postDiffEventSchema.parse(event);
      const stub = hubNamespace.get(hubNamespace.idFromName(GLOBAL_BROADCAST_HUB_NAME));
      await stub.broadcastPostEvent(safeEvent);
    } catch (error: unknown) {
      // 機密情報や投稿内容を露出させないためエラー型名のみ出力する
      console.error("Post event broadcast failed (DB commit already succeeded)", {
        name: error instanceof Error ? error.name : "UnknownError",
      });
    }
  })();

  if (waitUntil) {
    try {
      waitUntil(task);
      return;
    } catch {
      // executionCtx 未提供の環境ではバックグラウンド実行を継続
    }
  }
  void task;
};

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PostResponse } from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PostBroadcastHubNamespace } from "../types/bindings";
import { buildPostDiffEvent, notifyPostEventBestEffort } from "./post-events";

const SAMPLE_POST_ID = "550e8400-e29b-41d4-a716-446655440001";
const SAMPLE_TIMESTAMP = "2026-12-11T05:00:00.000Z";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRootDir = path.resolve(__dirname, "../..");
const require = createRequire(import.meta.url);

const createSamplePost = (): PostResponse => ({
  id: SAMPLE_POST_ID,
  title: "リアルタイム共有作品",
  url: "https://example.com/live",
  comment: "公開中です",
  status: "published",
  tags: ["Cloudflare", "Hono"],
  ogpImageUrl: null,
  createdAt: SAMPLE_TIMESTAMP,
  updatedAt: SAMPLE_TIMESTAMP,
});

describe("buildPostDiffEvent / notifyPostEventBestEffort", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Node.js ランタイムで Vitest エイリアスなしに app.ts・events.ts・posts-write.ts を読み込める", () => {
    const tsxCli = require.resolve("tsx/cli");
    const result = spawnSync(
      process.execPath,
      [
        tsxCli,
        "-e",
        'import { createApp } from "./src/app"; import "./src/routes/events"; import "./src/routes/posts-write"; console.log(typeof createApp().fetch);',
      ],
      {
        cwd: backendRootDir,
        encoding: "utf8",
      },
    );

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("function");
  });

  it("POST_BROADCAST_HUB 未設定時は何もせず正常終了し、post.deleted の UUID を小文字正規化する", () => {
    const event = buildPostDiffEvent({
      type: "post.deleted",
      postId: SAMPLE_POST_ID.toUpperCase(),
    });
    expect(event).toMatchObject({
      type: "post.deleted",
      postId: SAMPLE_POST_ID,
    });
    expect(() =>
      notifyPostEventBestEffort({
        hubNamespace: undefined,
        event,
      }),
    ).not.toThrow();
  });

  it("配信失敗時も例外を波及させず、機密や投稿内容を含まないログのみ残す", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const scheduledTasks: Array<Promise<unknown>> = [];
    const hubNamespace: PostBroadcastHubNamespace = {
      idFromName: vi.fn(() => ({ toString: () => "global-id" })),
      get: vi.fn(() => ({
        fetch: vi.fn(),
        broadcastPostEvent: vi
          .fn()
          .mockRejectedValue(new Error("secret-token-should-not-appear-in-logs")),
      })),
    };
    const event = buildPostDiffEvent({ type: "post.created", post: createSamplePost() });

    notifyPostEventBestEffort({
      hubNamespace,
      event,
      waitUntil: (promise) => {
        scheduledTasks.push(promise);
      },
    });

    await Promise.all(scheduledTasks);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("secret-token-should-not-appear-in-logs");
    expect(logged).not.toContain("リアルタイム共有作品");
  });
});

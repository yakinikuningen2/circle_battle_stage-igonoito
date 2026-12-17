import { describe, expect, it } from "vitest";
import {
  POST_EVENTS_WS_PATH,
  POST_EVENTS_WS_PING_MESSAGE,
  POST_EVENTS_WS_PONG_MESSAGE,
  postDiffEventSchema,
  postStreamServerMessageSchema,
} from "./event-schema";

const SAMPLE_EVENT_ID = "550e8400-e29b-41d4-a716-446655440099";
const SAMPLE_POST_ID = "550e8400-e29b-41d4-a716-446655440001";
const SAMPLE_TIMESTAMP = "2026-12-11T05:00:00.000Z";

const createSamplePost = () => ({
  id: SAMPLE_POST_ID,
  title: "リアルタイム配信テスト作品",
  url: "https://github.com/logeek/realtime",
  comment: "公開中の作品です",
  status: "published" as const,
  tags: ["TypeScript", "Cloudflare"],
  ogpImageUrl: null,
  createdAt: SAMPLE_TIMESTAMP,
  updatedAt: SAMPLE_TIMESTAMP,
});

describe("postDiffEventSchema", () => {
  it("接続確認・ping/pong 定数を公開する", () => {
    expect(POST_EVENTS_WS_PATH).toBe("/api/events");
    expect(POST_EVENTS_WS_PING_MESSAGE).toBe("ping");
    expect(POST_EVENTS_WS_PONG_MESSAGE).toBe("pong");
  });

  it("post.created / post.updated で authorDiscordId 等の非公開フィールドを除去する", () => {
    const created = postDiffEventSchema.parse({
      type: "post.created",
      eventId: SAMPLE_EVENT_ID,
      occurredAt: SAMPLE_TIMESTAMP,
      post: {
        ...createSamplePost(),
        authorDiscordId: "123456789012345678",
      },
    });
    expect(created.type).toBe("post.created");
    if (created.type === "post.created") {
      expect("authorDiscordId" in created.post).toBe(false);
    }

    const updated = postDiffEventSchema.parse({
      type: "post.updated",
      eventId: SAMPLE_EVENT_ID,
      occurredAt: SAMPLE_TIMESTAMP,
      post: {
        ...createSamplePost(),
        authorDiscordId: "123456789012345678",
      },
    });
    expect(updated.type).toBe("post.updated");
    if (updated.type === "post.updated") {
      expect("authorDiscordId" in updated.post).toBe(false);
    }
  });

  it.each(["post.created", "post.updated"] as const)(
    "%s の作品URLに保存済みの認証情報を含めない",
    (type) => {
      const post = createSamplePost();
      const url = new URL(post.url);
      url.username = "fixture-user";
      url.password = "fixture-password";
      const event = postDiffEventSchema.parse({
        type,
        eventId: SAMPLE_EVENT_ID,
        occurredAt: SAMPLE_TIMESTAMP,
        post: { ...post, url: url.href },
      });
      expect(event).toMatchObject({ post });
    },
  );

  it("post.deleted と connected を含むサーバーメッセージを受理する", () => {
    const deleted = postDiffEventSchema.parse({
      type: "post.deleted",
      eventId: SAMPLE_EVENT_ID,
      occurredAt: SAMPLE_TIMESTAMP,
      postId: SAMPLE_POST_ID,
    });
    expect(deleted).toEqual({
      type: "post.deleted",
      eventId: SAMPLE_EVENT_ID,
      occurredAt: SAMPLE_TIMESTAMP,
      postId: SAMPLE_POST_ID,
    });

    const connected = postStreamServerMessageSchema.parse({
      type: "connected",
      eventId: SAMPLE_EVENT_ID,
      occurredAt: SAMPLE_TIMESTAMP,
    });
    expect(connected.type).toBe("connected");
  });

  it("不正な URL や未知のイベント種別を拒否する", () => {
    expect(() =>
      postDiffEventSchema.parse({
        type: "post.created",
        eventId: SAMPLE_EVENT_ID,
        occurredAt: SAMPLE_TIMESTAMP,
        post: {
          ...createSamplePost(),
          url: "javascript:alert(1)",
        },
      }),
    ).toThrow();

    expect(() =>
      postStreamServerMessageSchema.parse({
        type: "post.unknown",
        eventId: SAMPLE_EVENT_ID,
        occurredAt: SAMPLE_TIMESTAMP,
      }),
    ).toThrow();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostResponse } from "@logeek/shared";
import { fetchPosts } from "./api-client";
import { PostEvents } from "./post-events";

vi.mock("./api-client", () => ({ fetchPosts: vi.fn() }));

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 1;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(public url: URL) {
    FakeSocket.instances.push(this);
  }
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
    this.onclose?.();
  });
  message(data: unknown) {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }
}

const id = "10000000-0000-4000-8000-000000000001";
const base: PostResponse = {
  id,
  title: "before",
  comment: "",
  status: "wip",
  tags: [],
  ogpImageUrl: null,
  url: "https://example.com",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const envelope = {
  eventId: "20000000-0000-4000-8000-000000000001",
  occurredAt: "2026-01-01T00:00:00.000Z",
};
const updated = { ...base, title: "after", updatedAt: "2026-01-01T00:00:01.000Z" };
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("document", {
    visibilityState: "visible",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  vi.mocked(fetchPosts).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("PostEvents", () => {
  it("does not mistake missing sampled posts for deletions, but never restores an actual deletion", async () => {
    const publish = vi.fn(),
      onPostChange = vi.fn();
    const readSnapshot = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([base])
      .mockResolvedValueOnce([base]);
    const client = new PostEvents(publish, undefined, undefined, {
      initialPosts: [base],
      sampleSize: 100,
      readSnapshot,
      onPostChange,
    });
    client.start();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    await client.sync();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [base] });
    socket.message({ ...envelope, type: "post.updated", post: updated });
    expect(onPostChange).toHaveBeenCalledExactlyOnceWith(id);
    socket.message({ ...envelope, type: "post.deleted", postId: id });
    await client.sync();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    client.stop();
  });

  it("immediately merges confirmed drawer saves without replacing newer snapshots or deleted posts", async () => {
    const publish = vi.fn();
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockResolvedValueOnce([base])
      .mockResolvedValueOnce([]);
    const stream = new PostEvents(publish);
    stream.start();
    await flush();
    stream.acceptSavedPost(updated);
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [updated] });
    await stream.sync();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [updated] });
    stream.acceptSavedPost(base);
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [updated] });
    await stream.sync();
    stream.acceptSavedPost(updated);
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    stream.stop();
  });

  it("replays events received during the connected snapshot and ignores stale updates and deleted posts", async () => {
    let finish!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            finish = r;
          }),
      );
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    expect(socket.url.href).toBe("wss://api.example.com/api/events");
    socket.message({ ...envelope, type: "connected" });
    socket.message({ ...envelope, type: "post.updated", post: updated });
    finish([base]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [updated] });
    socket.message({ ...envelope, type: "post.updated", post: base });
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [updated] });
    socket.message({ ...envelope, type: "post.deleted", postId: id });
    socket.message({ ...envelope, type: "post.updated", post: updated });
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    socket.message("invalid json");
    client.stop();
  });

  it("再送通知は完了演出を繰り返さず作品と挑戦を再取得する", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([]);
    const refresh = vi.fn();
    const client = new PostEvents(vi.fn(), refresh);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    const before = vi.mocked(fetchPosts).mock.calls.length;
    socket.message({ ...envelope, type: "challenges.changed" });
    expect(fetchPosts).toHaveBeenCalledTimes(before);
    socket.message({ ...envelope, type: "challenges.changed", resyncPosts: true });
    await flush();
    expect(fetchPosts).toHaveBeenCalledTimes(before + 1);
    expect(refresh.mock.calls.every((args) => args.length === 0)).toBe(true);
    client.stop();
  });
  it("clears a deleted completion and ignores a delayed copy of the completion event", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([]);
    const refresh = vi.fn();
    const removeCompletion = vi.fn();
    const client = new PostEvents(vi.fn(), refresh, removeCompletion);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    const completedChallengeId = "30000000-0000-4000-8000-000000000001";
    const created = { ...envelope, type: "post.created", completedChallengeId, post: base };
    refresh.mockClear();
    socket.message(created);
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ id: completedChallengeId, post: base });
    socket.message({ ...envelope, type: "post.deleted", postId: id });
    expect(removeCompletion).toHaveBeenCalledExactlyOnceWith(id);
    socket.message(created);
    expect(refresh).toHaveBeenCalledTimes(1);
    client.stop();
  });

  it("removes a completion when the next snapshot no longer contains its post", async () => {
    vi.mocked(fetchPosts).mockResolvedValueOnce([base]).mockResolvedValueOnce([]);
    const removeCompletion = vi.fn();
    const client = new PostEvents(vi.fn(), vi.fn(), removeCompletion);
    client.start();
    await flush();
    FakeSocket.instances[0]!.message({ ...envelope, type: "connected" });
    await flush();
    expect(removeCompletion).toHaveBeenCalledExactlyOnceWith(id);
    client.stop();
  });

  it("reconnects, refreshes the snapshot, and stops reconnecting after unmount", async () => {
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockResolvedValueOnce([base])
      .mockResolvedValueOnce([updated]);
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    FakeSocket.instances[0]!.message({ ...envelope, type: "connected" });
    await flush();
    FakeSocket.instances[0]!.close();
    await vi.advanceTimersByTimeAsync(1000);
    FakeSocket.instances[1]!.message({ ...envelope, type: "connected" });
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [updated] });
    client.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("does not restore a post deleted while a stale snapshot is in flight", async () => {
    let finish!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            finish = r;
          }),
      );
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    socket.message({ ...envelope, type: "post.deleted", postId: id });
    socket.message({ ...envelope, type: "post.updated", post: updated });
    finish([base]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    client.stop();
  });

  it("ignores delayed events for a known post removed by a full snapshot", async () => {
    vi.mocked(fetchPosts).mockResolvedValueOnce([base]).mockResolvedValueOnce([]);
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    socket.message({ ...envelope, type: "post.updated", post: updated });
    socket.message({ ...envelope, type: "post.created", post: base });
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    client.stop();
  });

  it("drops buffered updates to missing posts but keeps new creations during sync", async () => {
    const created = { ...base, id: "10000000-0000-4000-8000-000000000002" };
    let finish!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    socket.message({ ...envelope, type: "post.updated", post: updated });
    socket.message({ ...envelope, type: "post.created", post: created });
    finish([]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [created] });
    client.stop();
  });

  it("does not replay events from an older request after a second tab-resume snapshot", async () => {
    let finishOld!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockResolvedValueOnce([]);
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    await flush();
    await vi.advanceTimersByTimeAsync(30_001);
    const onVisibility = vi
      .mocked(document.addEventListener)
      .mock.calls.find(([type]) => type === "visibilitychange")![1] as () => void;
    onVisibility();
    socket.message({ ...envelope, type: "post.created", post: base });
    // The post is deleted while its deletion notification is lost. A later
    // snapshot must supersede events received before this newer request.
    onVisibility();
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    finishOld([]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    client.stop();
  });

  it("applies events received after a newer snapshot request begins", async () => {
    let finishOld!: (posts: PostResponse[]) => void;
    let finishNew!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishNew = resolve;
          }),
      );
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    await flush();
    void client.sync();
    void client.sync();
    socket.message({ ...envelope, type: "post.created", post: base });
    finishNew([]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [base] });
    finishOld([]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [base] });
    client.stop();
  });

  it("removes a received deletion immediately even when disconnected during synchronization", async () => {
    let finishOld!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      );
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    socket.message({ ...envelope, type: "post.deleted", postId: id });
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    socket.close();
    finishOld([base]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    client.stop();
  });

  it("keeps the REST list available when WebSocket is unavailable", async () => {
    vi.mocked(fetchPosts).mockResolvedValueOnce([base]);
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    FakeSocket.instances[0]!.close();
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [base] });
    client.stop();
  });

  it("discards a previous connection's buffered update after a deletion during disconnection", async () => {
    let finishOld!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([base])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishOld = resolve;
          }),
      )
      .mockResolvedValueOnce([]);
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();
    const first = FakeSocket.instances[0]!;
    first.message({ ...envelope, type: "connected" });
    first.message({ ...envelope, type: "post.updated", post: updated });
    first.close();
    await vi.advanceTimersByTimeAsync(1000);
    FakeSocket.instances[1]!.message({ ...envelope, type: "connected" });
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    finishOld([base]);
    await flush();
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [] });
    client.stop();
  });

  it("increases reconnect delays for short connections and resets only after a stable connection", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([]);
    const client = new PostEvents(vi.fn());
    client.start();
    await flush();
    FakeSocket.instances[0]!.message({ ...envelope, type: "connected" });
    await flush();
    FakeSocket.instances[0]!.close();
    await vi.advanceTimersByTimeAsync(1000);
    FakeSocket.instances[1]!.message({ ...envelope, type: "connected" });
    await flush();
    FakeSocket.instances[1]!.close();
    await vi.advanceTimersByTimeAsync(1999);
    expect(FakeSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    const stable = FakeSocket.instances[2]!;
    stable.message({ ...envelope, type: "connected" });
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    stable.message("pong");
    await vi.advanceTimersByTimeAsync(30_000);
    stable.message("pong");
    stable.close();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.instances).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.instances).toHaveLength(4);
    client.stop();
  });

  it("reconnects when pong is missing and does not reconnect when pong arrives", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([]);
    const client = new PostEvents(vi.fn());
    client.start();
    await flush();
    const first = FakeSocket.instances[0]!;
    first.message({ ...envelope, type: "connected" });
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first.send).toHaveBeenCalledWith("ping");
    first.message("pong");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.instances).toHaveLength(2);
    client.stop();
  });

  it("reconnects after a pong timeout even if the socket does not report close", async () => {
    vi.mocked(fetchPosts).mockResolvedValue([]);
    const client = new PostEvents(vi.fn());
    client.start();
    await flush();
    const socket = FakeSocket.instances[0]!;
    socket.close.mockImplementation(() => {});
    socket.message({ ...envelope, type: "connected" });
    await flush();
    await vi.advanceTimersByTimeAsync(41_000);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(FakeSocket.instances).toHaveLength(2);
    client.stop();
  });

  it("schedules periodic synchronization from completion rather than timer start", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "ftp://api.example.com");
    let finish!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue([]);
    const client = new PostEvents(vi.fn());
    client.start();
    await vi.advanceTimersByTimeAsync(8000);
    finish([base]);
    await flush();
    await vi.advanceTimersByTimeAsync(179_999);
    expect(fetchPosts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchPosts).toHaveBeenCalledTimes(2);
    client.stop();
  });

  it("resyncs from the API on same-updatedAt author mismatches without restoring stale unlinked links", async () => {
    const staleWithOldX: PostResponse = {
      ...base,
      author: {
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: "https://x.com/old_x",
      },
    };
    const latestUnlinked: PostResponse = {
      ...base,
      author: {
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: null,
      },
    };

    let finishInitialSync!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([staleWithOldX])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishInitialSync = resolve;
          }),
      )
      .mockResolvedValueOnce([latestUnlinked]);

    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();

    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    // 同期中に古い X リンクを含む同一 updatedAt の更新通知を受信した直後に解除後スナップショットが返る
    socket.message({ ...envelope, type: "post.updated", post: staleWithOldX });
    finishInitialSync([latestUnlinked]);
    await flush();
    await flush();

    expect(fetchPosts).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [latestUnlinked] });
    // 同一作者情報での同一 updatedAt 通知では不要な再同期を行わない
    socket.message({ ...envelope, type: "post.updated", post: latestUnlinked });
    expect(fetchPosts).toHaveBeenCalledTimes(3);
    client.stop();
  });

  it("resyncs from the API when live post.updated arrives with the same updatedAt and newly attached author", async () => {
    const withAuthor: PostResponse = {
      ...base,
      author: {
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: "https://x.com/kento_x",
      },
    };
    vi.mocked(fetchPosts).mockResolvedValueOnce([]).mockResolvedValueOnce([withAuthor]);
    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();

    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "post.created", post: base });
    socket.message({ ...envelope, type: "post.updated", post: withAuthor });
    await flush();

    expect(fetchPosts).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [withAuthor] });
    client.stop();
  });

  it("resyncs from the API when buffered post.created has the same updatedAt but different author", async () => {
    const withOldX: PostResponse = {
      ...base,
      author: {
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: "https://x.com/old_x",
      },
    };
    const withUnlinkedX: PostResponse = {
      ...base,
      author: {
        displayName: "Kento",
        githubUrl: "https://github.com/kento-dev",
        xUrl: null,
      },
    };
    let finishSync!: (posts: PostResponse[]) => void;
    vi.mocked(fetchPosts)
      .mockResolvedValueOnce([])
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSync = resolve;
          }),
      )
      .mockResolvedValueOnce([withUnlinkedX]);

    const publish = vi.fn();
    const client = new PostEvents(publish);
    client.start();
    await flush();

    const socket = FakeSocket.instances[0]!;
    socket.message({ ...envelope, type: "connected" });
    socket.message({ ...envelope, type: "post.created", post: withOldX });
    finishSync([withUnlinkedX]);
    await flush();
    await flush();

    expect(fetchPosts).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith({ status: "success", posts: [withUnlinkedX] });
    client.stop();
  });
});

import {
  POST_EVENTS_WS_PATH,
  POST_EVENTS_WS_PING_MESSAGE,
  POST_EVENTS_WS_PONG_MESSAGE,
  postStreamServerMessageSchema,
  type PostDiffEvent,
  type PostResponse,
} from "@logeek/shared";
import { fetchPosts } from "@/lib/api-client";

export const WEB_CHALLENGE_STARTED_EVENT = "logeek:web-challenge-started";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };
type PostEventsOptions = {
  readSnapshot?: (signal?: AbortSignal) => Promise<PostResponse[]>;
  initialPosts?: PostResponse[];
  sampleSize?: number;
  onPostChange?: (id: string) => void;
};
const TOMBSTONE_TTL = 5 * 60_000;
const MAX_TOMBSTONES = 1000;
// Periodic snapshots also repair missed post-commit events on an otherwise healthy socket.
const SYNC_INTERVAL = 180_000;
const STABLE_CONNECTION = 60_000;
const PING_INTERVAL = 30_000;
const PONG_TIMEOUT = 10_000;

function areAuthorsEqual(left: PostResponse["author"], right: PostResponse["author"]): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.displayName === right.displayName &&
    left.githubUrl === right.githubUrl &&
    left.xUrl === right.xUrl
  );
}

export class PostEvents {
  private socket?: WebSocket;
  private controller?: AbortController;
  private reconnect?: ReturnType<typeof setTimeout>;
  private periodic?: ReturnType<typeof setTimeout>;
  private ping?: ReturnType<typeof setInterval>;
  private pong?: ReturnType<typeof setTimeout>;
  private handshake?: ReturnType<typeof setTimeout>;
  private stable?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private failures = 0;
  private posts: PostResponse[] = [];
  private loaded = false;
  private pending: PostDiffEvent[] | null = null;
  private deleted = new Map<string, number>();
  private lastSync = 0;
  private needsResync = false;

  constructor(
    private readonly publish: (state: State) => void,
    private readonly refreshChallenges?: (completed?: { id: string; post: PostResponse }) => void,
    private readonly removeCompletion?: (postId: string) => void,
    private readonly options: PostEventsOptions = {},
  ) {
    if (options.initialPosts) {
      this.posts = [...options.initialPosts];
      this.loaded = true;
      this.lastSync = Date.now();
    }
  }

  start() {
    this.stopped = false;
    if (this.loaded) this.scheduleSync(SYNC_INTERVAL);
    else void this.sync(); // REST remains usable while WebSocket is unavailable.
    this.connect();
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  stop() {
    this.stopped = true;
    this.needsResync = false;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.controller?.abort();
    clearTimeout(this.reconnect);
    clearTimeout(this.handshake);
    clearTimeout(this.periodic);
    clearInterval(this.ping);
    clearTimeout(this.pong);
    clearTimeout(this.stable);
    this.socket?.close();
  }

  private onVisibility = () => {
    if (document.visibilityState !== "visible") {
      clearTimeout(this.periodic);
      return;
    }
    if (Date.now() - this.lastSync >= 30_000) void this.sync();
    else this.scheduleSync(Math.max(0, SYNC_INTERVAL - (Date.now() - this.lastSync)));
  };

  private scheduleSync(delay: number) {
    clearTimeout(this.periodic);
    if (this.stopped || document.visibilityState !== "visible") return;
    this.periodic = setTimeout(() => void this.sync(), delay);
  }

  private prune() {
    const cutoff = Date.now() - TOMBSTONE_TTL;
    for (const [id, at] of this.deleted) if (at < cutoff) this.deleted.delete(id);
    while (this.deleted.size > MAX_TOMBSTONES)
      this.deleted.delete(this.deleted.keys().next().value!);
  }

  private apply(posts: PostResponse[], event: PostDiffEvent): PostResponse[] {
    if (event.type === "challenges.changed") return posts;
    this.prune();
    if (event.type === "post.deleted") {
      this.deleted.delete(event.postId);
      this.deleted.set(event.postId, Date.now());
      this.prune();
      return posts.filter((post) => post.id !== event.postId);
    }
    if (this.deleted.has(event.post.id)) return posts;
    if (event.type === "post.created" && event.completedChallengeId)
      this.refreshChallenges?.({ id: event.completedChallengeId, post: event.post });
    const previous = posts.find((post) => post.id === event.post.id);
    // An update outside the current random graph sample is not a new graph node.
    if (!previous && event.type === "post.updated" && this.options.sampleSize !== undefined)
      return posts;
    if (previous && Date.parse(previous.updatedAt) >= Date.parse(event.post.updatedAt)) {
      if (
        Date.parse(previous.updatedAt) === Date.parse(event.post.updatedAt) &&
        this.options.sampleSize === undefined &&
        !areAuthorsEqual(previous.author, event.post.author)
      ) {
        // updatedAt が同一でも作者プロフィールが変化している場合は、古い通知で上書きせず API から再取得する
        this.needsResync = true;
      }
      return posts;
    }
    this.options.onPostChange?.(event.post.id);
    return [...posts.filter((post) => post.id !== event.post.id), event.post];
  }

  private emit() {
    this.posts.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    if (this.options.sampleSize !== undefined)
      this.posts = this.posts.slice(0, this.options.sampleSize);
    this.publish({ status: "success", posts: [...this.posts] });
  }

  acceptSavedPost(post: PostResponse) {
    if (this.stopped || this.deleted.has(post.id)) return;
    const index = this.posts.findIndex(({ id }) => id === post.id);
    const current = this.posts[index];
    // A late save reply must not overwrite a newer stream event or recreate a deleted post.
    if (!current || Date.parse(post.updatedAt) <= Date.parse(current.updatedAt)) return;
    this.posts[index] = post;
    this.emit();
  }

  async sync() {
    if (this.stopped) return;
    clearTimeout(this.periodic);
    this.refreshChallenges?.();
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    // Each request supersedes older buffered events: its newer snapshot also
    // reflects changes that happened before this request began.
    const events: PostDiffEvent[] = [];
    this.pending = events;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const snapshot = await (this.options.readSnapshot ?? fetchPosts)(controller.signal);
      if (controller !== this.controller || this.stopped) return;
      // A successful full snapshot also reveals deletions missed by the socket.
      // Only previously known IDs are eligible: buffered creations may be newer.
      // Missing from a sampled graph response does not mean a project was deleted.
      if (this.options.sampleSize === undefined) {
        const snapshotIds = new Set(snapshot.map((post) => post.id));
        const now = Date.now();
        for (const { id } of this.posts) {
          if (!snapshotIds.has(id)) {
            this.deleted.set(id, now);
            this.removeCompletion?.(id);
          }
        }
      }
      this.prune();
      this.posts = snapshot
        .filter((post) => !this.deleted.has(post.id))
        .map((post) => {
          const current = this.posts.find((item) => item.id === post.id);
          return current && Date.parse(current.updatedAt) > Date.parse(post.updatedAt)
            ? current
            : post;
        });
      for (const event of events) this.posts = this.apply(this.posts, event);
      this.pending = null;
      this.loaded = true;
      this.lastSync = Date.now();
      this.emit();
      if (this.needsResync) {
        this.needsResync = false;
        void this.sync();
      }
    } catch {
      if (controller !== this.controller || this.stopped) return;
      this.pending = null;
      for (const event of events) this.posts = this.apply(this.posts, event);
      this.needsResync = false;
      if (this.loaded) this.emit();
      else this.publish({ status: "error" });
    } finally {
      clearTimeout(timeout);
      if (controller === this.controller && !this.stopped) this.scheduleSync(SYNC_INTERVAL);
    }
  }

  private disconnect(socket: WebSocket, acknowledged: boolean) {
    if (socket !== this.socket || this.stopped) return;
    const wasSyncing = this.pending !== null;
    this.socket = undefined;
    clearTimeout(this.handshake);
    clearTimeout(this.stable);
    clearTimeout(this.pong);
    clearInterval(this.ping);
    if (acknowledged) {
      this.controller?.abort();
      this.controller = undefined;
      this.pending = null;
      // Preserve the REST-only experience when a connected socket fails.
      if (!this.loaded) void this.sync();
      else if (wasSyncing) this.scheduleSync(SYNC_INTERVAL);
    }
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
    this.reconnect = setTimeout(() => this.connect(), delay);
  }

  private connect() {
    if (this.stopped) return;
    try {
      const url = new URL(POST_EVENTS_WS_PATH, process.env.NEXT_PUBLIC_API_URL);
      if (url.protocol !== "https:" && url.protocol !== "http:") return;
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      this.socket = socket;
      let acknowledged = false;
      this.handshake = setTimeout(() => {
        socket.close();
        this.disconnect(socket, acknowledged);
      }, 10_000);
      socket.onmessage = (message) => {
        if (socket !== this.socket || this.stopped || typeof message.data !== "string") return;
        if (message.data === POST_EVENTS_WS_PONG_MESSAGE) {
          clearTimeout(this.pong);
          this.pong = undefined;
          return;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(message.data);
        } catch {
          return;
        }
        const parsed = postStreamServerMessageSchema.safeParse(raw);
        if (!parsed.success) return;
        const event = parsed.data;
        if (event.type === "challenges.changed") {
          if (event.resyncPosts) void this.sync();
          else this.refreshChallenges?.();
          return;
        }
        if (event.type === "post.deleted") this.removeCompletion?.(event.postId);
        if (event.type === "connected") {
          if (acknowledged) return;
          acknowledged = true;
          clearTimeout(this.handshake);
          clearTimeout(this.stable);
          this.stable = setTimeout(() => {
            if (socket === this.socket) this.failures = 0;
          }, STABLE_CONNECTION);
          clearInterval(this.ping);
          this.ping = setInterval(() => {
            if (socket.readyState !== WebSocket.OPEN) return;
            try {
              socket.send(POST_EVENTS_WS_PING_MESSAGE);
            } catch {
              socket.close();
              this.disconnect(socket, acknowledged);
              return;
            }
            this.pong = setTimeout(() => {
              if (socket !== this.socket) return;
              socket.close();
              this.disconnect(socket, acknowledged);
            }, PONG_TIMEOUT);
          }, PING_INTERVAL);
          void this.sync();
        } else if (this.pending) {
          if (event.type === "post.deleted") {
            this.posts = this.apply(this.posts, event);
            if (this.loaded) this.emit();
          }
          this.pending.push(event);
          if (this.pending.length > 5000) {
            socket.close();
            this.disconnect(socket, acknowledged);
          }
        } else {
          this.posts = this.apply(this.posts, event);
          if (this.loaded) this.emit();
          if (this.needsResync) {
            this.needsResync = false;
            void this.sync();
          }
        }
      };
      socket.onerror = () => {
        socket.close();
        this.disconnect(socket, acknowledged);
      };
      socket.onclose = () => this.disconnect(socket, acknowledged);
    } catch {
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
      this.reconnect = setTimeout(() => this.connect(), delay);
    }
  }
}

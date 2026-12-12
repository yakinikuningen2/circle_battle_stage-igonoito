import {
  POST_EVENTS_WS_PATH,
  POST_EVENTS_WS_PING_MESSAGE,
  POST_EVENTS_WS_PONG_MESSAGE,
  postStreamServerMessageSchema,
  type PostDiffEvent,
  type PostResponse,
} from "@logeek/shared";
import { fetchPosts } from "@/lib/api-client";

type State =
  { status: "loading" } | { status: "error" } | { status: "success"; posts: PostResponse[] };
const TOMBSTONE_TTL = 5 * 60_000;
const MAX_TOMBSTONES = 1000;

export class PostEvents {
  private socket?: WebSocket;
  private controller?: AbortController;
  private reconnect?: ReturnType<typeof setTimeout>;
  private periodic?: ReturnType<typeof setInterval>;
  private ping?: ReturnType<typeof setInterval>;
  private handshake?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private failures = 0;
  private posts: PostResponse[] = [];
  private loaded = false;
  private pending: PostDiffEvent[] | null = null;
  private deleted = new Map<string, number>();
  private lastSync = 0;

  constructor(private readonly publish: (state: State) => void) {}

  start() {
    this.stopped = false;
    void this.sync(); // REST remains usable while WebSocket is unavailable.
    this.connect();
    document.addEventListener("visibilitychange", this.onVisibility);
    this.periodic = setInterval(() => {
      if (document.visibilityState === "visible" && Date.now() - this.lastSync >= 180_000)
        void this.sync();
    }, 180_000);
  }

  stop() {
    this.stopped = true;
    document.removeEventListener("visibilitychange", this.onVisibility);
    this.controller?.abort();
    clearTimeout(this.reconnect);
    clearTimeout(this.handshake);
    clearInterval(this.periodic);
    clearInterval(this.ping);
    this.socket?.close();
  }

  private onVisibility = () => {
    if (document.visibilityState === "visible" && Date.now() - this.lastSync >= 30_000)
      void this.sync();
  };

  private prune() {
    const cutoff = Date.now() - TOMBSTONE_TTL;
    for (const [id, at] of this.deleted) if (at < cutoff) this.deleted.delete(id);
    while (this.deleted.size > MAX_TOMBSTONES)
      this.deleted.delete(this.deleted.keys().next().value!);
  }

  private apply(posts: PostResponse[], event: PostDiffEvent): PostResponse[] {
    this.prune();
    if (event.type === "post.deleted") {
      this.deleted.delete(event.postId);
      this.deleted.set(event.postId, Date.now());
      this.prune();
      return posts.filter((post) => post.id !== event.postId);
    }
    if (this.deleted.has(event.post.id)) return posts;
    const previous = posts.find((post) => post.id === event.post.id);
    if (previous && Date.parse(previous.updatedAt) >= Date.parse(event.post.updatedAt))
      return posts;
    return [...posts.filter((post) => post.id !== event.post.id), event.post];
  }

  private emit() {
    this.posts.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    this.publish({ status: "success", posts: [...this.posts] });
  }

  async sync() {
    if (this.stopped) return;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    // Carry events from a superseded request into the new snapshot cycle.
    const events = this.pending ?? [];
    this.pending = events;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      const snapshot = await fetchPosts(controller.signal);
      if (controller !== this.controller || this.stopped) return;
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
    } catch {
      if (controller !== this.controller || this.stopped) return;
      this.pending = null;
      for (const event of events) this.posts = this.apply(this.posts, event);
      if (this.loaded) this.emit();
      else this.publish({ status: "error" });
    } finally {
      clearTimeout(timeout);
    }
  }

  private connect() {
    if (this.stopped) return;
    try {
      const url = new URL(POST_EVENTS_WS_PATH, process.env.NEXT_PUBLIC_API_URL);
      if (url.protocol !== "https:" && url.protocol !== "http:") return;
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      this.socket = socket;
      this.handshake = setTimeout(() => socket.close(), 10_000);
      socket.onmessage = (message) => {
        if (
          socket !== this.socket ||
          this.stopped ||
          typeof message.data !== "string" ||
          message.data === POST_EVENTS_WS_PONG_MESSAGE
        )
          return;
        let raw: unknown;
        try {
          raw = JSON.parse(message.data);
        } catch {
          return;
        }
        const parsed = postStreamServerMessageSchema.safeParse(raw);
        if (!parsed.success) return;
        const event = parsed.data;
        if (event.type === "connected") {
          clearTimeout(this.handshake);
          this.failures = 0;
          clearInterval(this.ping);
          this.ping = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) socket.send(POST_EVENTS_WS_PING_MESSAGE);
          }, 30_000);
          void this.sync();
        } else if (this.pending) {
          this.pending.push(event);
          if (this.pending.length > 5000) socket.close();
        } else {
          this.posts = this.apply(this.posts, event);
          if (this.loaded) this.emit();
        }
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (socket !== this.socket || this.stopped) return;
        clearTimeout(this.handshake);
        clearInterval(this.ping);
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
        this.reconnect = setTimeout(() => this.connect(), delay);
      };
    } catch {
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
      this.reconnect = setTimeout(() => this.connect(), delay);
    }
  }
}

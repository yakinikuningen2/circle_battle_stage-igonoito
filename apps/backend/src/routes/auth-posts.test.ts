import type { UpdatePostInput } from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { AppError } from "../errors/app-error";
import { createLogAuthTokens, readDiscordAuthConfig } from "../services/discord-auth";
import { createPostReadService } from "../services/post-read-service";
import { workerRuntimeEnvReader, type BackendBindings } from "../types/bindings";

const origin = "https://log.example.test";
const guildId = "100000000000000002";
const roleId = "100000000000000003";
const owner = "100000000000000004";
const other = "100000000000000005";
const id = "8bae4652-f892-4c9f-9da6-822b31af1432";
const missingId = "8bae4652-f892-4c9f-9da6-822b31af1433";
const path = "/api/auth/posts/" + id;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fixture() {
  const env: BackendBindings = {
    LOG_WEB_ORIGIN: origin,
    LOG_AUTH_SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    DISCORD_CLIENT_ID: "100000000000000001",
    DISCORD_CLIENT_SECRET: "mock-oauth-only",
    DISCORD_BOT_TOKEN: "mock-bot-only",
    DISCORD_GUILD_ID: guildId,
    DISCORD_ACTIVE_MEMBER_ROLE_ID: roleId,
    INTERNAL_API_SECRET: "mock-internal-only",
  };
  const dbRow = {
    id,
    title: "元タイトル",
    comment: "",
    url: "https://example.test/",
    status: "published" as const,
    ogpImageUrl: null,
    createdAt: new Date("2026-12-16T05:00:00Z"),
    updatedAt: new Date("2026-12-16T05:00:00Z"),
    authorDiscordId: owner,
    tagName: "Hono",
    tagSource: "manual" as const,
  };
  const read = createPostReadService({
    findLatestPostRows: async () => [],
    findPostRowsById: async (requestedId) => (requestedId === id ? [dbRow] : []),
  });
  const update = vi.fn(async (requestedId: string, change: UpdatePostInput) => {
    if (requestedId !== id)
      throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "No such fixture" });
    if (change.authorDiscordId !== owner)
      throw new AppError({ statusCode: 403, code: "FORBIDDEN", message: "Not the owner" });
    return {
      ...dbRow,
      title: change.title ?? dbRow.title,
      comment: change.comment ?? dbRow.comment,
      url: change.url ?? dbRow.url,
      ...(change.team ? { team: change.team } : {}),
      tags: ["Hono"],
      createdAt: dbRow.createdAt.toISOString(),
      updatedAt: dbRow.updatedAt.toISOString(),
    };
  });
  const notifyPostEvent = vi.fn();
  const app = createApp({
    envReader: workerRuntimeEnvReader,
    postsInternalRead: { authorPostReadService: read },
    postsWrite: { updatePost: update, notifyPostEvent },
  });
  const member = (memberId: string, options: { roles?: string[]; pending?: boolean } = {}) =>
    Response.json({
      user: { id: memberId, username: "fixture" },
      roles: options.roles ?? [roleId],
      pending: options.pending ?? false,
    });
  const state = {
    member: (memberId: string) => member(memberId),
  };
  const discord = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://discord.com");
    expect(init.redirect).toBe("manual");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bot mock-bot-only");
    const match = parsed.pathname.match(/^\/api\/v10\/guilds\/(\d+)\/members\/(\d+)$/);
    expect(match?.[1]).toBe(guildId);
    return state.member(match![2]!);
  });
  vi.stubGlobal("fetch", discord);

  const cookie = async (memberId = owner, seconds = 300) => {
    const tokens = await createLogAuthTokens(readDiscordAuthConfig(env)!);
    const session = await tokens.issue(
      "session",
      { discordId: memberId, displayName: "fixture" },
      seconds,
    );
    return "__Host-log-auth-session=" + session;
  };
  const get = (session = "", requestPath = path) =>
    app.request(requestPath, { headers: { Cookie: session } }, env);
  const patch = (session: string, data: unknown, source = origin, requestPath = path) =>
    app.request(
      requestPath,
      {
        method: "PATCH",
        headers: { Cookie: session, Origin: source, "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
      env,
    );
  return { env, app, update, notifyPostEvent, state, member, discord, cookie, get, patch };
}

describe("LOG owner-only editing with the shared Discord login", () => {
  it("does not store or broadcast credentials submitted by the signed-in owner", async () => {
    const f = fixture();
    const url = new URL("https://example.test/work");
    url.username = "fixture-user";
    url.password = "fixture-password";
    const res = await f.patch(await f.cookie(), { url: url.href });

    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("認証情報を含まない公開用URL");
    expect(body).not.toContain("fixture-user");
    expect(body).not.toContain("fixture-password");
    expect(f.update).not.toHaveBeenCalled();
    expect(f.notifyPostEvent).not.toHaveBeenCalled();
  });

  it("passes only server-derived owner and editable fields, returns public posts and emits the update event", async () => {
    const f = fixture();
    const session = await f.cookie();
    const read = await f.get(session);
    expect(read.status).toBe(200);
    expect(read.headers.get("Cache-Control")).toContain("no-store");
    const before = await read.json();
    expect(before).toMatchObject({ id, title: "元タイトル", tags: ["Hono"] });
    expect(before).not.toHaveProperty("authorDiscordId");
    expect(before).not.toHaveProperty("manualTags");
    const patch = await f.patch(session, {
      title: "  新タイトル  ",
      url: "https://example.test/new",
      authorDiscordId: other,
      status: "wip",
      tags: ["ignored"],
    });
    expect(patch.status).toBe(200);
    const after = await patch.json();
    expect(after).toMatchObject({ id, title: "新タイトル", status: "published" });
    expect(after).not.toHaveProperty("authorDiscordId");
    expect(f.update).toHaveBeenCalledExactlyOnceWith(id, {
      title: "新タイトル",
      url: "https://example.test/new",
      authorDiscordId: owner,
    });
    expect(f.discord).toHaveBeenCalledTimes(2);
    expect(f.notifyPostEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "post.updated", post: expect.objectContaining({ id }) }),
    );
  });

  it("sets or clears public team credit without sharing edit permissions", async () => {
    const f = fixture();
    const team = { name: "  チーム Log  ", members: [" 春 ", "秋", "春"] };
    const saved = await f.patch(await f.cookie(), { team });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      team: { name: "チーム Log", members: ["春", "秋"] },
    });
    expect(f.update).toHaveBeenLastCalledWith(id, {
      authorDiscordId: owner,
      team: { name: "チーム Log", members: ["春", "秋"] },
    });
    expect((await f.patch(await f.cookie(other), { team: null })).status).toBe(404);
    expect((await f.patch(await f.cookie(), { team: null })).status).toBe(200);
    expect(f.update).toHaveBeenLastCalledWith(id, { authorDiscordId: owner, team: null });
  });

  it("rejects invalid public team credit before writing", async () => {
    const f = fixture();
    const session = await f.cookie();
    for (const team of [
      { name: "", members: ["春"] },
      { name: "班", members: ["x".repeat(51)] },
      { name: "班", members: ["<@100000000000000004>"] },
      { name: "班", members: [], discordUserId: owner },
      { name: "班", members: Array.from({ length: 11 }, (_, i) => "人" + i) },
    ]) {
      expect((await f.patch(session, { team })).status).toBe(400);
    }
    expect(f.update).not.toHaveBeenCalled();
  });

  it("keeps no-session requests unauthorized, and leaves unrelated Origin rejection silent", async () => {
    const f = fixture();
    expect((await f.get()).status).toBe(401);
    expect((await f.patch("", { title: "更新" })).status).toBe(401);
    expect((await f.get(await f.cookie(owner, -1))).status).toBe(401);
    const originDenied = await f.patch(
      await f.cookie(),
      { title: "更新" },
      "https://other.example.test",
    );
    expect(originDenied.status).toBe(403);
    expect(originDenied.headers.has("Set-Cookie")).toBe(false);
    expect((await originDenied.json()).error.details?.reauthenticate).toBeUndefined();
    expect(f.discord).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
  });

  it("normalizes non-owner, missing post and missing ID as 404 without changing the session", async () => {
    const f = fixture();
    const otherSession = await f.cookie(other);
    const ownerSession = await f.cookie();
    for (const response of [
      await f.get(otherSession),
      await f.patch(otherSession, { title: "更新" }),
      await f.get(ownerSession, "/api/auth/posts/" + missingId),
      await f.patch(ownerSession, { title: "更新" }, origin, "/api/auth/posts/" + missingId),
      await f.get(ownerSession, "/api/auth/posts/not-a-uuid"),
    ]) {
      expect(response.status).toBe(404);
      expect(response.headers.has("Set-Cookie")).toBe(false);
      expect((await response.json()).error.code).toBe("NOT_FOUND");
    }
    expect(f.notifyPostEvent).not.toHaveBeenCalled();
  });

  it.each(["role removed", "pending", "not in guild", "identity mismatch"])(
    "checks live membership before reading or writing and clears a rejected session: %s",
    async (condition) => {
      const f = fixture();
      const session = await f.cookie();
      f.state.member = (memberId) => {
        if (condition === "role removed") return f.member(memberId, { roles: [] });
        if (condition === "pending") return f.member(memberId, { pending: true });
        if (condition === "not in guild") return Response.json({ code: 10007 }, { status: 404 });
        return f.member(other);
      };
      for (const response of [await f.get(session), await f.patch(session, { title: "更新" })]) {
        expect(response.status).toBe(403);
        expect(response.headers.get("Set-Cookie")).toContain("__Host-log-auth-session=");
        expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
        expect((await response.json()).error.details.reauthenticate).toEqual(["true"]);
      }
      expect(f.update).not.toHaveBeenCalled();
      expect(f.notifyPostEvent).not.toHaveBeenCalled();
    },
  );

  it("distinguishes transient membership failures before writing from an unknown DB/API outcome", async () => {
    const f = fixture();
    const session = await f.cookie();
    f.state.member = () => Response.json({ code: 10004 }, { status: 404 });
    const readUnavailable = await f.get(session);
    const patchUnavailable = await f.patch(session, { title: "更新" });
    for (const response of [readUnavailable, patchUnavailable]) {
      expect(response.status).toBe(503);
      expect(response.headers.has("Set-Cookie")).toBe(false);
      expect((await response.json()).error.details.editOutcome).toEqual(["not-saved"]);
    }
    expect(f.update).not.toHaveBeenCalled();

    f.state.member = (memberId) => f.member(memberId);
    f.update.mockRejectedValueOnce(new Error("Fixture commit status unavailable"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unknown = await f.patch(session, { title: "更新" });
    expect(unknown.status).toBe(500);
    expect((await unknown.json()).error.details?.editOutcome).toBeUndefined();
    expect(f.update).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing Bot update independently authenticated by the internal secret", async () => {
    const f = fixture();
    const existing = (secret: string) =>
      f.app.request(
        "/api/posts/" + id,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": secret,
          },
          body: JSON.stringify({ title: "Bot更新", authorDiscordId: owner }),
        },
        f.env,
      );
    expect((await existing("wrong")).status).toBe(403);
    expect((await existing("mock-internal-only")).status).toBe(200);
    expect(f.update).toHaveBeenCalledExactlyOnceWith(id, {
      title: "Bot更新",
      authorDiscordId: owner,
    });
    expect(f.discord).not.toHaveBeenCalled();
  });
});

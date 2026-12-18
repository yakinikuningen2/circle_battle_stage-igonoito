import { buildTeamEditPatch, teamEditFields } from "./owned-post-client";
import { afterEach, expect, it, vi } from "vitest";
import { loadOwnedPostForEditing, saveOwnedPostForEditing } from "./owned-post-client";
import { forwardOwnedPost } from "./owned-post-proxy";

const id = "8502fa7b-4b43-4d94-a81d-4e3d2ea3e3a0";
const web = "https://log.example.test";
const api = "https://api.example.test";
const cookie = "__Host-log-auth-session=encrypted";
const fields = { title: "作品", comment: "", url: "https://example.org" };
const post = {
  id,
  ...fields,
  status: "wip",
  tags: [],
  ogpImageUrl: null,
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};
const patch = (headers: Record<string, string> = {}, body = '{"title":"作品"}') =>
  new Request(web + "/api/me/posts/" + id, {
    method: "PATCH",
    headers: { Cookie: cookie, Origin: web, "Content-Type": "application/json", ...headers },
    body,
  });
const signal = () => new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

it("only forwards the LOG session to the fixed owner endpoint and returns a public post", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { ...post, authorDiscordId: "private", manualTags: ["internal"] },
        { headers: { "Set-Cookie": "__Host-log-auth-session=new; Path=/; Secure; HttpOnly" } },
      ),
    );
  const request = patch({
    Cookie: "other=1; " + cookie + "; __Host-log-auth-state=private; log-auth-session=local",
    Authorization: "private",
  });
  const response = await forwardOwnedPost(request, id, api, fetcher);
  const [target, init] = fetcher.mock.calls[0];
  expect(String(target)).toBe(api + "/api/auth/posts/" + id);
  expect(init).toMatchObject({
    method: "PATCH",
    redirect: "manual",
    cache: "no-store",
    body: '{"title":"作品"}',
  });
  expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
    accept: "application/json",
    "content-type": "application/json",
    cookie,
    origin: web,
  });
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(await response.json()).toEqual(post);
});

it("forwards bounded plain-text team credit and an explicit clear, without Discord IDs", async () => {
  const team = { name: "チーム Log", members: ["春", "秋"] };
  for (const choice of [team, null]) {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(choice ? { ...post, team: choice } : post));
    const response = await forwardOwnedPost(
      patch({}, JSON.stringify({ team: choice })),
      id,
      api,
      fetcher,
    );
    expect(response.status).toBe(200);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ team: choice });
    expect((await response.json()).team).toEqual(choice ?? undefined);
  }
  const fetcher = vi.fn<typeof fetch>();
  const invalid = { ...team, memberDiscordIds: ["not allowed"] };
  expect(
    (await forwardOwnedPost(patch({}, JSON.stringify({ team: invalid })), id, api, fetcher)).status,
  ).toBe(400);
  expect(fetcher).not.toHaveBeenCalled();
});

it("supports loopback GET without sending HTTPS cookies, query strings or OAuth state", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(post));
  const req = new Request("http://localhost:3100/api/me/posts/" + id + "?q=123", {
    headers: { Cookie: cookie + "; log-auth-session=dev; log-auth-state=other" },
  });
  expect((await forwardOwnedPost(req, id, "http://127.0.0.1:8787", fetcher)).status).toBe(200);
  const [target, init] = fetcher.mock.calls[0];
  expect(String(target)).toBe("http://127.0.0.1:8787/api/auth/posts/" + id);
  expect(new Headers(init?.headers).get("Cookie")).toBe("log-auth-session=dev");
});

it("rejects invalid requests locally, even with a spoofed identity or a multi-byte oversized body", async () => {
  const fetcher = vi.fn<typeof fetch>();
  for (const [request, status] of [
    [patch({ Origin: "" }), 403],
    [patch({ Origin: "https://elsewhere.example" }), 403],
    [patch({ "Sec-Fetch-Site": "same-site" }), 403],
    [patch({ "Content-Type": "text/plain" }), 400],
    [patch({ Cookie: "log-auth-session=dev" }), 401],
    [patch({ Cookie: cookie + "; " + cookie }), 401],
    [patch({}, "{}"), 400],
    [patch({}, '{"title":"作品","authorDiscordId":"spoof"}'), 400],
    [patch({}, '{"tags":[]}'), 400],
    [patch({}, JSON.stringify({ comment: "あ".repeat(5500) })), 413],
  ] as const)
    expect((await forwardOwnedPost(request, id, api, fetcher)).status).toBe(status);
  expect((await forwardOwnedPost(patch(), "../login", api, fetcher)).status).toBe(404);
  for (const base of [undefined, "http://untrusted.test", api + "/other"])
    expect((await forwardOwnedPost(patch(), id, base, fetcher)).status).toBe(503);
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects post edit URLs containing credentials without forwarding or echoing them", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const url = new URL("https://example.test/work");
  url.username = "fixture-user";
  url.password = "fixture-password";

  const response = await forwardOwnedPost(
    patch({}, JSON.stringify({ url: url.href })),
    id,
    api,
    fetcher,
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ code: "not-saved" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("only expires the matching session on server-confirmed role loss, not Origin denial", async () => {
  const headers = new Headers();
  headers.append(
    "Set-Cookie",
    "__Host-log-auth-session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
  );
  headers.append("Set-Cookie", "__Host-log-auth-state=; Path=/; Max-Age=0; HttpOnly; Secure");
  const fetcher = vi.fn<typeof fetch>();
  for (const reauth of [false, true]) {
    fetcher.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "FORBIDDEN",
            message: "hidden",
            details: reauth ? { reauthenticate: ["true"] } : {},
          },
        },
        { status: 403, headers },
      ),
    );
    const response = await forwardOwnedPost(patch(), id, api, fetcher);
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual(
      reauth ? ["__Host-log-auth-session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure"] : [],
    );
    expect(await response.json()).toEqual({ code: reauth ? "reauthenticate" : "not-saved" });
  }
});

it("distinguishes known pre-write failures from lost replies without leaking backend errors or retrying", async () => {
  const fetcher = vi.fn<typeof fetch>();
  for (const response of [
    Response.redirect("https://other.example"),
    Response.json({ ...post, id: "00000000-0000-4000-8000-000000000001" }),
    Response.json({ error: "hidden" }, { status: 503 }),
    Response.json({ ...post, comment: "x".repeat(65536) }),
  ]) {
    fetcher.mockResolvedValueOnce(response);
    expect(await (await forwardOwnedPost(patch(), id, api, fetcher)).json()).toEqual({
      code: "unconfirmed",
    });
  }
  fetcher.mockRejectedValueOnce(new Error("private"));
  expect(await (await forwardOwnedPost(patch(), id, api, fetcher)).json()).toEqual({
    code: "unconfirmed",
  });
  fetcher.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: "INTERNAL_SERVER_ERROR",
          message: "hidden",
          details: { editOutcome: ["not-saved"] },
        },
      },
      { status: 503 },
    ),
  );
  expect(await (await forwardOwnedPost(patch(), id, api, fetcher)).json()).toEqual({
    code: "not-saved",
  });
  expect(fetcher).toHaveBeenCalledTimes(6);
});

it.each([401, 403, 404])("silently hides the editor for %i", async (status) => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal("fetch", fetcher);
  expect(await loadOwnedPostForEditing(id, signal())).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("loads only editable fields and reports outages only for authenticated readers", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(post));
  vi.stubGlobal("fetch", fetcher);
  expect(await loadOwnedPostForEditing(id, signal())).toEqual(fields);
  expect(fetcher).toHaveBeenCalledWith(
    "/api/me/posts/" + id,
    expect.objectContaining({ credentials: "same-origin", redirect: "error" }),
  );
  for (const authenticated of [false, true]) {
    fetcher
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ authenticated, displayName: "test" }));
    expect(await loadOwnedPostForEditing(id, signal())).toBe(authenticated ? "unavailable" : null);
  }
});

it("never retries a PATCH and requires confirmation from the expected post", async () => {
  const fetcher = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost"))
    .mockResolvedValueOnce(Response.json({ code: "not-saved" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json(post));
  vi.stubGlobal("fetch", fetcher);
  for (const status of ["unconfirmed", "not-saved", "unconfirmed", { post }]) {
    expect(await saveOwnedPostForEditing(id, { title: fields.title })).toEqual(status);
  }
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(fetcher).toHaveBeenCalledWith(
    "/api/me/posts/" + id,
    expect.objectContaining({ method: "PATCH", body: '{"title":"作品"}', redirect: "error" }),
  );
});

it("does not rewrite team names when only other post fields are edited", () => {
  const original = { name: "Team", members: ["Surname, Given", "山田、花子", "A，B"] };
  expect(buildTeamEditPatch(original, teamEditFields(original))).toEqual({ ok: true, patch: {} });
});

it("splits team members only on line breaks, and clears the team only when both inputs are empty", () => {
  const original = { name: "Team", members: ["Surname, Given"] };
  expect(
    buildTeamEditPatch(original, {
      teamName: " Team ",
      teamMembers: "Surname, Given\r\n山田、花子\n A，B ",
    }),
  ).toEqual({
    ok: true,
    patch: { team: { name: "Team", members: ["Surname, Given", "山田、花子", "A，B"] } },
  });
  expect(buildTeamEditPatch(original, { teamName: "", teamMembers: "" })).toEqual({
    ok: true,
    patch: { team: null },
  });
  expect(buildTeamEditPatch(original, { teamName: "", teamMembers: "A" }).ok).toBe(false);
});

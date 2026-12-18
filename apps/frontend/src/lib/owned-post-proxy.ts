import {
  apiErrorResponseSchema,
  postIdSchema,
  postResponseSchema,
  postTeamSchema,
  postUrlInputSchema,
} from "@logeek/shared";
import {
  backendOrigin,
  limitBody,
  localhost,
  matchesLogOrigin,
  outboundCookies,
} from "./log-auth-proxy";

const responseHeaders = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const editSchema = postResponseSchema
  .pick({ title: true, comment: true })
  .extend({ url: postUrlInputSchema, team: postTeamSchema.nullable() })
  .partial()
  .strict();
const isJson = (headers: Headers) =>
  /^application\/json(?:\s*;|$)/i.test(headers.get("Content-Type") ?? "");

export async function forwardOwnedPost(
  request: Request,
  id: string,
  backendBase: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const headers = new Headers(responseHeaders);
  const fail = (
    status: number,
    code: "not-saved" | "unconfirmed" | "reauthenticate" = "not-saved",
  ) => Response.json({ code }, { status, headers });
  const writing = request.method === "PATCH";
  if (!writing && request.method !== "GET") return fail(405);
  if (!postIdSchema.safeParse(id).success) return fail(404);
  const url = new URL(request.url);
  const local = url.protocol === "http:" && localhost(url.hostname);
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if (writing && (!origin || !matchesLogOrigin(origin, url) || (site && site !== "same-origin")))
    return fail(403);
  const name = local ? "log-auth-session" : "__Host-log-auth-session";
  const cookies = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith(name + "="));
  if (cookies.length !== 1 || !/^[\w-]{1,4096}$/.test(cookies[0].slice(name.length + 1)))
    return fail(401);
  const base = backendOrigin(backendBase);
  if (!base) return fail(503);
  const upstreamHeaders = new Headers({ Accept: "application/json", Cookie: cookies[0] });
  // Reserve enough time for live membership checks, URL preview extraction and the DB write.
  const signal = AbortSignal.timeout(writing ? 15_000 : 8_000);
  let body: string | undefined;
  if (writing) {
    if (!request.body || !isJson(request.headers)) return fail(400);
    try {
      const raw = await limitBody(request, 16_384, signal);
      if (raw === null) return fail(413);
      const edit = editSchema.safeParse(JSON.parse(raw));
      if (!edit.success || !Object.keys(edit.data).length) return fail(400);
      body = JSON.stringify(edit.data);
    } catch {
      return fail(400);
    }
    upstreamHeaders.set("Content-Type", "application/json");
    upstreamHeaders.set("Origin", origin!);
  }

  const unknown = () => fail(502, writing ? "unconfirmed" : "not-saved");
  try {
    const upstream = await fetcher(new URL("/api/auth/posts/" + id.toLowerCase(), base), {
      method: request.method,
      headers: upstreamHeaders,
      body,
      signal,
      cache: "no-store",
      redirect: "manual",
    });
    const { status } = upstream;
    if ([400, 404, 413, 422].includes(status)) return fail(status);
    if (status === 401) return fail(401, "reauthenticate");
    if (!isJson(upstream.headers)) return status === 403 ? fail(403) : unknown();
    const raw = await limitBody(upstream, 65_536, signal);
    if (raw === null) return unknown();
    const data: unknown = JSON.parse(raw);
    if (status === 200) {
      const post = postResponseSchema.safeParse(data);
      return post.success && post.data.id.toLowerCase() === id.toLowerCase()
        ? Response.json(post.data, { headers })
        : unknown();
    }
    const details = apiErrorResponseSchema.safeParse(data).data?.error.details;
    if (status === 403) {
      if (details?.reauthenticate?.[0] !== "true") return fail(403);
      // Only mirror a deletion of this session. Never relay tokens, state or arbitrary attributes.
      if (
        outboundCookies(upstream.headers).some(
          (value) => value.startsWith(name + "=;") && /;\s*Max-Age=0(?:;|$)/i.test(value),
        )
      ) {
        headers.set(
          "Set-Cookie",
          name + "=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax" + (local ? "" : "; Secure"),
        );
      }
      return fail(403, "reauthenticate");
    }
    if (status === 503 && details?.editOutcome?.[0] === "not-saved") return fail(503);
    return unknown();
  } catch {
    // The backend may already have saved a PATCH. Do not retry it or expose backend details.
    return unknown();
  }
}

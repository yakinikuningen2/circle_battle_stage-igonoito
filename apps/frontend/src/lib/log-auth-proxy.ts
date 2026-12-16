import { parseLogAuthSession } from "./log-auth-client";

const callbackLimits = { code: 512, state: 1024, error: 128, iss: 1024 } as const;
const modes = {
  session: "GET",
  login: "GET",
  callback: "GET",
  logout: "POST",
} as const;
type Mode = keyof typeof modes;
const cookies = new Set([
  "__Host-log-auth-state",
  "__Host-log-auth-session",
  "log-auth-state",
  "log-auth-session",
]);
const replyHeaders = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const fail = (status: number) =>
  Response.json(
    { error: { code: "AUTH_UNAVAILABLE", message: "ログイン状況を確認できませんでした。" } },
    { status, headers: replyHeaders },
  );
export const localhost = (host: string) => ["127.0.0.1", "localhost", "[::1]"].includes(host);

// Next dev may canonicalize the request URL's loopback alias.
export function matchesLogOrigin(raw: string | null, destination: URL) {
  if (raw === destination.origin) return true;
  if (!raw || destination.protocol !== "http:" || !localhost(destination.hostname)) return false;
  try {
    const source = new URL(raw);
    return (
      raw === source.origin &&
      source.protocol === "http:" &&
      localhost(source.hostname) &&
      source.port === destination.port
    );
  } catch {
    return false;
  }
}

export function backendOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (url.protocol === "https:" || (url.protocol === "http:" && localhost(url.hostname)))
      return url.origin;
  } catch {
    /* No implicit network fallback. */
  }
  return null;
}
function nameFromCookie(value: string) {
  return value.split("=", 1)[0].trim();
}
function allowedCookie(value: string, local: boolean) {
  const name = nameFromCookie(value);
  return cookies.has(name) && (local ? !name.startsWith("__Host-") : name.startsWith("__Host-"));
}
export function outboundCookies(headers: Headers) {
  const list = headers.getSetCookie?.();
  if (list?.length) return list;
  // Cloudflare's Web API makes this available for Set-Cookie specifically.
  const cloudflareHeaders = headers as Headers & { getAll?: (name: string) => string[] };
  if (cloudflareHeaders.getAll) return cloudflareHeaders.getAll("Set-Cookie");
  const single = headers.get("Set-Cookie");
  return single ? [single] : [];
}
export async function limitBody(
  request: Pick<Request, "body">,
  maxBytes: number,
  signal?: AbortSignal,
) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const body = new Uint8Array(maxBytes);
  let n = 0;
  try {
    signal?.throwIfAborted();
    while (true) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) return new TextDecoder().decode(body.subarray(0, n));
      if (n + value.byteLength > body.length) {
        cancel();
        return null;
      }
      body.set(value, n);
      n += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
const navigationError = (reason: "signin" | "unavailable" = "unavailable") =>
  new Response(null, {
    status: 303,
    headers: { ...replyHeaders, Location: "/?authError=" + reason },
  });

async function localLogout(request: Request, url: URL, local: boolean) {
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (
    !matchesLogOrigin(origin, url) ||
    (fetchSite !== null && fetchSite !== "same-origin") ||
    !/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")
  )
    return fail(403);
  try {
    const body = await limitBody(request, 1024);
    const parsed: unknown = body === null ? null : JSON.parse(body);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length
    )
      return fail(400);
  } catch {
    return fail(400);
  }
  const headers = new Headers(replyHeaders);
  // Session/state are host-only, stateless cookies. Expire them even if Backend is down.
  for (const name of cookies) {
    if (allowedCookie(name, local))
      headers.append(
        "Set-Cookie",
        `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${local ? "" : "; Secure"}`,
      );
  }
  return Response.json({ authenticated: false }, { headers });
}

function safeRedirect(raw: string | null, destination: URL, mode: Mode) {
  if (!raw) return null;
  try {
    const url = new URL(raw, destination.origin);
    if (url.username || url.password || url.hash) return null;
    if (
      mode === "login" &&
      url.origin === "https://discord.com" &&
      url.pathname === "/oauth2/authorize"
    )
      return url.href;
    const query = [...url.searchParams];
    if (
      (mode === "callback" || mode === "login") &&
      matchesLogOrigin(url.origin, destination) &&
      url.pathname === "/" &&
      (query.length === 0 ||
        (query.length === 1 &&
          query[0][0] === "authError" &&
          ["forbidden", "signin", "unavailable"].includes(query[0][1])))
    )
      return url.pathname + url.search;
  } catch {
    /* Ignore an unexpected redirect target. */
  }
  return null;
}

export async function forwardLogAuth(
  request: Request,
  rawMode: string,
  backendBase: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!Object.hasOwn(modes, rawMode)) return fail(404);
  const mode = rawMode as Mode;
  if (request.method !== modes[mode]) return fail(405);
  const navigating = mode === "login" || mode === "callback";
  const requestFailed = (status: number) => (navigating ? navigationError() : fail(status));
  const url = new URL(request.url);
  const local = url.protocol === "http:" && localhost(url.hostname);
  if (mode === "logout") return localLogout(request, url, local);
  const base = backendOrigin(backendBase);
  if (!base) return requestFailed(503);
  const target = new URL("/api/auth/" + mode, base);
  const headers = new Headers({ Accept: "application/json" });
  const cookie = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => allowedCookie(c, local))
    .join("; ");
  if (cookie.length > 8192) return requestFailed(400);
  if (cookie) headers.set("Cookie", cookie);
  let body: string | undefined;
  try {
    if (mode === "callback") {
      const fields: Record<string, string> = {};
      for (const [key, max] of Object.entries(callbackLimits)) {
        const values = url.searchParams.getAll(key);
        if (values.length > 1 || (values[0]?.length ?? 0) > max) return navigationError("signin");
        if (values.length) fields[key] = values[0];
      }
      // Browser GET is required by OAuth; send sensitive callback data only in the relay body.
      const localHost = local ? request.headers.get("Host") : null;
      const browserOrigin = localHost ? "http://" + localHost : url.origin;
      headers.set("Origin", matchesLogOrigin(browserOrigin, url) ? browserOrigin : url.origin);
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(fields);
    }
    const upstream = await fetcher(target, {
      method: mode === "callback" ? "POST" : request.method,
      headers,
      body,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    const resultHeaders = new Headers(replyHeaders);
    for (const value of outboundCookies(upstream.headers)) {
      if (
        allowedCookie(value, local) &&
        /;\s*Path=\/(?:;|$)/i.test(value) &&
        /;\s*HttpOnly(?:;|$)/i.test(value) &&
        !/;\s*Domain=/i.test(value) &&
        (local || /;\s*Secure(?:;|$)/i.test(value))
      )
        resultHeaders.append("Set-Cookie", value);
    }
    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      const location = safeRedirect(upstream.headers.get("Location"), url, mode);
      if (!location) return requestFailed(502);
      resultHeaders.set("Location", location);
      return new Response(null, { status: 303, headers: resultHeaders });
    }
    if (navigating) return navigationError();
    if (!upstream.ok) return fail(upstream.status);
    if (!(upstream.headers.get("Content-Type") ?? "").match(/^application\/json(?:\s*;|$)/i))
      return fail(502);
    const session = parseLogAuthSession(await upstream.json());
    return Response.json(session, { status: upstream.status, headers: resultHeaders });
  } catch {
    // OAuth code, cookies and upstream details must not end up in logs.
    return requestFailed(503);
  }
}

const modes = {
  session: "GET",
  login: "GET",
  callback: "GET",
  draw: "POST",
  confirm: "POST",
  logout: "POST",
  retire: "POST",
} as const;
type Mode = keyof typeof modes;
const cookies = new Set([
  "__Host-log-gacha-state",
  "__Host-log-gacha-session",
  "log-gacha-state",
  "log-gacha-session",
]);
const replyHeaders = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const fail = (status: number) =>
  Response.json(
    { error: { code: "GACHA_UNAVAILABLE", message: "ガチャに接続できませんでした。" } },
    { status, headers: replyHeaders },
  );
const localhost = (host: string) => ["127.0.0.1", "localhost", "[::1]"].includes(host);

// Next dev may canonicalize the request URL's loopback alias; the backend
// still sees and validates the original browser Origin against LOG_WEB_ORIGIN.
function matchesLogOrigin(raw: string | null, destination: URL) {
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

function backendOrigin(raw: string | undefined): string | null {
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
function outboundCookies(headers: Headers) {
  const list = headers.getSetCookie?.();
  if (list?.length) return list;
  // Cloudflare's Web API makes this available for Set-Cookie specifically.
  const cloudflareHeaders = headers as Headers & { getAll?: (name: string) => string[] };
  if (cloudflareHeaders.getAll) return cloudflareHeaders.getAll("Set-Cookie");
  const single = headers.get("Set-Cookie");
  return single ? [single] : [];
}
async function limitBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const body = new Uint8Array(8192);
  let n = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return new TextDecoder().decode(body.subarray(0, n));
      if (n + value.byteLength > body.length) {
        void reader.cancel().catch(() => {});
        return null;
      }
      body.set(value, n);
      n += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}
function safeRedirect(raw: string, destination: URL, mode: Mode) {
  try {
    const location = new URL(raw, destination.origin);
    if (location.username || location.password || location.hash) return null;
    if (
      mode === "login" &&
      location.origin === "https://discord.com" &&
      location.pathname === "/oauth2/authorize"
    )
      return location.href;
    if (
      (mode === "callback" || mode === "login") &&
      matchesLogOrigin(location.origin, destination) &&
      location.pathname === "/" &&
      location.searchParams.get("gacha") === "1" &&
      [...location.searchParams].every(
        ([k, v]) =>
          (k === "gacha" && v === "1") ||
          (k === "gachaError" && ["forbidden", "signin", "unavailable"].includes(v)),
      )
    )
      return location.pathname + location.search;
  } catch {
    /* Ignore unexpected redirect targets. */
  }
  return null;
}

export async function forwardLogGacha(
  request: Request,
  rawMode: string,
  backendBase: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  if (!Object.hasOwn(modes, rawMode)) return fail(404);
  const mode = rawMode as Mode;
  if (request.method !== modes[mode]) return fail(405);
  const base = backendOrigin(backendBase);
  if (!base) return fail(503);
  const url = new URL(request.url);
  const local = url.protocol === "http:" && localhost(url.hostname);
  const target = new URL("/api/gacha/" + mode, base);
  const headers = new Headers({ Accept: "application/json" });
  const cookie = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => allowedCookie(c, local))
    .join("; ");
  if (cookie.length > 8192) return fail(400);
  if (cookie) headers.set("Cookie", cookie);
  let body: string | undefined;
  try {
    if (request.method === "POST") {
      const origin = request.headers.get("Origin");
      if (
        !origin ||
        !matchesLogOrigin(origin, url) ||
        !/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")
      )
        return fail(403);
      headers.set("Origin", origin);
      headers.set("Content-Type", "application/json");
      const result = await limitBody(request);
      if (result === null) return fail(400);
      body = result;
    }
    if (mode === "callback") {
      for (const k of ["code", "state", "error", "iss"] as const) {
        const all = url.searchParams.getAll(k);
        if (all.length > 1 || all.some((value) => value.length > 1024)) return fail(400);
        if (all[0]) target.searchParams.set(k, all[0]);
      }
    }
    const upstream = await fetcher(target, {
      method: request.method,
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
      const location = safeRedirect(upstream.headers.get("Location") ?? "", url, mode);
      if (!location) return fail(502);
      resultHeaders.set("Location", location);
      return new Response(null, { status: 303, headers: resultHeaders });
    }
    if (!(upstream.headers.get("Content-Type") ?? "").match(/^application\/json(?:\s*;|$)/i))
      return fail(502);
    resultHeaders.set("Content-Type", "application/json");
    return new Response(upstream.body, { status: upstream.status, headers: resultHeaders });
  } catch {
    // OAuth code, cookies and upstream details must not end up in logs.
    return fail(503);
  }
}

import {
  apiErrorResponseSchema,
  webGachaDrawInputSchema,
  webGachaDraftResponseSchema,
  webGachaConfirmInputSchema,
  webGachaConfirmResponseSchema,
} from "@logeek/shared";
import {
  backendOrigin,
  limitBody,
  localhost,
  matchesLogOrigin,
  outboundCookies,
} from "./log-auth-proxy";

const defaults = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
const jsonType = (headers: Headers) =>
  /^application\/json(?:\s*;|$)/i.test(headers.get("Content-Type") ?? "");

export async function forwardWebGacha(
  request: Request,
  action: string,
  backendBase: string | undefined,
  send: typeof fetch = fetch,
) {
  const headers = new Headers(defaults);
  const fail = (status: number, message: string) =>
    Response.json({ error: { message } }, { status, headers });
  const unavailable = () =>
    fail(
      503,
      action === "confirm"
        ? "登録結果を確認できません。同じお題で決定を再試行できます。"
        : "お題を引けませんでした。通信を確認して再試行してください。",
    );
  if (action !== "draw" && action !== "confirm") return fail(404, "機能が見つかりません。");
  if (request.method !== "POST") return fail(405, "POSTが必要です。");
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if (!origin || !matchesLogOrigin(origin, url) || (site && site !== "same-origin"))
    return fail(403, "LOGから操作してください。");
  if (!jsonType(request.headers)) return fail(400, "JSONが必要です。");
  const secure = !(url.protocol === "http:" && localhost(url.hostname));
  const name = (secure ? "__Host-" : "") + "log-auth-session";
  const parts = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c.startsWith(name + "="));
  if (parts.length !== 1 || !/^[\w-]{40,4096}$/.test(parts[0].slice(name.length + 1)))
    return fail(401, "Discordでログインしてください。");
  const base = backendOrigin(backendBase);
  if (!base) return unavailable();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);

  let body;
  try {
    const raw = await limitBody(request, 8192, signal);
    if (raw === null) return fail(413, "リクエストが大きすぎます。");
    const schema = action === "draw" ? webGachaDrawInputSchema : webGachaConfirmInputSchema;
    const parsed = schema.safeParse(JSON.parse(raw));
    if (!parsed.success) return fail(400, "入力値が不正です。");
    body = JSON.stringify(parsed.data);
  } catch {
    return fail(400, "入力値が不正です。");
  }

  try {
    const response = await send(new URL("/api/auth/gacha/" + action, base), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Origin: origin,
        Cookie: parts[0],
      },
      body,
      signal,
      cache: "no-store",
      redirect: "manual",
    });
    if (!jsonType(response.headers)) return unavailable();
    const raw = await limitBody(response, 8192, signal);
    if (raw === null) return unavailable();
    const data: unknown = JSON.parse(raw);
    if (response.ok) {
      const result = (
        action === "draw" ? webGachaDraftResponseSchema : webGachaConfirmResponseSchema
      ).safeParse(data);
      return result.success ? Response.json(result.data, { headers }) : unavailable();
    }
    if (response.status === 401 || response.status === 403) {
      if (
        outboundCookies(response.headers).some(
          (entry) => entry.startsWith(name + "=;") && /;\s*Max-Age=0(?:;|$)/i.test(entry),
        )
      ) {
        headers.set(
          "Set-Cookie",
          name + "=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax" + (secure ? "; Secure" : ""),
        );
      }
    }
    if ([400, 401, 403, 409, 413].includes(response.status)) {
      const validation = apiErrorResponseSchema.safeParse(data);
      if (validation.success) return fail(response.status, validation.data.error.message);
    }
    return unavailable();
  } catch {
    return unavailable();
  }
}

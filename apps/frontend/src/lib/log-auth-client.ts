export type LogAuthSession =
  { authenticated: false } | { authenticated: true; displayName: string };
export const guestSession: LogAuthSession = { authenticated: false };
export const sessionChangeKey = "logeek:auth-session";

const authErrors = {
  forbidden:
    "指定のDiscordサーバーの現役LoGeekメンバーだけがログインできます。閲覧はログイン不要です。",
  signin: "Discordログインを完了できませんでした。閲覧はログイン不要です。",
  unavailable: "Discordログインに接続できませんでした。閲覧はログイン不要です。",
} as const;

export function readAuthNotice(url: URL) {
  const key = url.searchParams.get("authError");
  if (key === null) return null;
  const cleanUrl = new URL(url);
  cleanUrl.searchParams.delete("authError");
  return {
    message: Object.hasOwn(authErrors, key) ? authErrors[key as keyof typeof authErrors] : "",
    path: cleanUrl.pathname + cleanUrl.search + cleanUrl.hash,
  };
}

export function parseLogAuthSession(value: unknown): LogAuthSession {
  if (!value || typeof value !== "object") throw new Error("Invalid LOG session response");
  const session = value as Record<string, unknown>;
  if (session.authenticated === false) return guestSession;
  if (
    session.authenticated === true &&
    typeof session.displayName === "string" &&
    session.displayName.trim() &&
    session.displayName.length <= 100
  )
    return { authenticated: true, displayName: session.displayName };
  throw new Error("Invalid LOG session response");
}

export function makeLogAuthClient(fetcher: typeof fetch = fetch) {
  async function request(action: "session" | "logout", signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(8_000);
    const response = await fetcher("/api/auth/" + action, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(action === "logout"
        ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
        : { method: "GET" }),
    });
    if (!response.ok) throw new Error("LOG session request failed");
    return parseLogAuthSession(await response.json());
  }
  return {
    session: (signal?: AbortSignal) => request("session", signal),
    async logout() {
      if ((await request("logout")).authenticated) throw new Error("LOG logout not acknowledged");
    },
  };
}

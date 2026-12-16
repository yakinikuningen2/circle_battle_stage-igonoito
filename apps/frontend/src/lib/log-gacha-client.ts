export type LogPrompt = { theme: string; format: string; rule: string };
export type LogGachaResult = {
  challengeId: string;
  notification: "sent" | "failed" | "already_started";
};
export type LogGachaAccount = { displayName: string; accountRevision: string };
export type LogGachaActive = LogPrompt & { id: string; startedAt: string };
export type LogGachaSession =
  | { authenticated: false }
  | ({ authenticated: true; activeChallenge: LogGachaActive | null } & LogGachaAccount);
export type LogGachaDraft = { prompt: LogPrompt; ticket: string } & LogGachaAccount;
export type LogGachaClient = {
  session: () => Promise<LogGachaSession>;
  draw: () => Promise<LogGachaDraft>;
  confirm: (ticket: string) => Promise<LogGachaResult>;
  logout: () => Promise<void>;
  retire: (challengeId: string, accountRevision: string) => Promise<void>;
};
export class LogGachaRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object")
    throw new LogGachaRequestError(503, "ガチャに接続できませんでした。");
  return value as Record<string, unknown>;
}

function parseAccount(value: Record<string, unknown>): LogGachaAccount {
  if (
    typeof value.displayName !== "string" ||
    !value.displayName ||
    typeof value.accountRevision !== "string" ||
    !value.accountRevision
  )
    throw new LogGachaRequestError(503, "ログイン中のアカウントを確認できませんでした。");
  return { displayName: value.displayName, accountRevision: value.accountRevision };
}

function parsePrompt(value: unknown): LogPrompt {
  const prompt = object(value);
  if (
    typeof prompt.theme !== "string" ||
    typeof prompt.format !== "string" ||
    typeof prompt.rule !== "string"
  )
    throw new LogGachaRequestError(503, "お題を確認できませんでした。");
  return { theme: prompt.theme, format: prompt.format, rule: prompt.rule };
}

function parseActive(value: unknown): LogGachaActive | null {
  if (value === null) return null;
  const active = object(value);
  if (typeof active.id !== "string" || !active.id || typeof active.startedAt !== "string")
    throw new LogGachaRequestError(503, "挑戦中のお題を確認できませんでした。");
  return { ...parsePrompt(active), id: active.id, startedAt: active.startedAt };
}

export function isSameLogGachaSession(
  expected: Pick<LogGachaAccount, "accountRevision">,
  actual: LogGachaSession,
): actual is Extract<LogGachaSession, { authenticated: true }> {
  return actual.authenticated && expected.accountRevision === actual.accountRevision;
}

export async function submitReviewedLogGachaDraft(
  client: Pick<LogGachaClient, "session" | "confirm">,
  draft: LogGachaDraft,
): Promise<
  | { kind: "confirmed"; result: LogGachaResult }
  | { kind: "session-changed"; session: LogGachaSession }
> {
  const session = await client.session();
  if (!isSameLogGachaSession(draft, session)) return { kind: "session-changed", session };
  return { kind: "confirmed", result: await client.confirm(draft.ticket) };
}

export const makeLogGachaClient = (fetcher: typeof fetch = fetch): LogGachaClient => {
  async function send(action: string, body?: object) {
    try {
      const response = await fetcher("/api/gacha/" + action, {
        method: body ? "POST" : "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        ...(body
          ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
          : {}),
        signal: AbortSignal.timeout(12_000),
      });
      const data = object(await response.json());
      if (!response.ok) {
        const error = data.error && typeof data.error === "object" ? object(data.error) : {};
        throw new LogGachaRequestError(
          response.status,
          typeof error.message === "string" ? error.message : "ガチャに接続できませんでした。",
        );
      }
      return data;
    } catch (error) {
      if (error instanceof LogGachaRequestError) throw error;
      throw new LogGachaRequestError(503, "通信を確認できませんでした。もう一度お試しください。");
    }
  }

  return {
    async session() {
      const value = await send("session");
      if (value.authenticated === false) return { authenticated: false };
      if (value.authenticated !== true)
        throw new LogGachaRequestError(503, "ログイン状態を確認できませんでした。");
      return {
        authenticated: true,
        ...parseAccount(value),
        activeChallenge: parseActive(value.activeChallenge),
      };
    },
    async draw() {
      const value = await send("draw", {});
      if (typeof value.ticket !== "string" || !value.ticket)
        throw new LogGachaRequestError(503, "お題を確認できませんでした。");
      return { prompt: parsePrompt(value.prompt), ticket: value.ticket, ...parseAccount(value) };
    },
    async logout() {
      const value = await send("logout", {});
      if (value.authenticated !== false)
        throw new LogGachaRequestError(503, "ログアウトを確認できませんでした。");
    },
    async retire(challengeId, accountRevision) {
      const value = await send("retire", { challengeId, accountRevision });
      if (value.retired !== true)
        throw new LogGachaRequestError(503, "リタイアを確認できませんでした。");
    },
    async confirm(ticket) {
      const value = await send("confirm", { ticket });
      if (
        typeof value.challengeId !== "string" ||
        !["sent", "failed", "already_started"].includes(String(value.notification))
      )
        throw new LogGachaRequestError(
          503,
          "登録を確認できませんでした。同じお題で再試行できます。",
        );
      return {
        challengeId: value.challengeId,
        notification: value.notification as LogGachaResult["notification"],
      };
    },
  };
};

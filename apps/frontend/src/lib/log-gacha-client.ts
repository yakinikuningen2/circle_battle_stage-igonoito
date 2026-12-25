export type LogPrompt = { theme: string; format: string; rule: string };
export type LogGachaResult = {
  challengeId: string;
  notification: "sent" | "failed" | "already_started";
};
export type LogGachaClient = {
  session: () => Promise<{ authenticated: boolean; displayName?: string }>;
  draw: () => Promise<{ prompt: LogPrompt; ticket: string }>;
  confirm: (ticket: string) => Promise<LogGachaResult>;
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
      return {
        authenticated: value.authenticated === true,
        ...(typeof value.displayName === "string" ? { displayName: value.displayName } : {}),
      };
    },
    async draw() {
      const value = await send("draw", {});
      const prompt = object(value.prompt);
      if (
        typeof prompt.theme !== "string" ||
        typeof prompt.format !== "string" ||
        typeof prompt.rule !== "string" ||
        typeof value.ticket !== "string" ||
        !value.ticket
      )
        throw new LogGachaRequestError(503, "お題を確認できませんでした。");
      return {
        prompt: { theme: prompt.theme, format: prompt.format, rule: prompt.rule },
        ticket: value.ticket,
      };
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

import { truncateDiscordMessage } from "./register-modal";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const DEFAULT_DISCORD_REST_TIMEOUT_MS = 10_000;

export type DiscordRestOperation = "edit_original" | "public_followup";

/**
 * Interaction Token や Webhook URL を一切メッセージに含めない安全なエラー型。
 */
export class DiscordRestError extends Error {
  readonly operation: DiscordRestOperation;
  readonly statusCode?: number;
  readonly reason: "http_error" | "timeout" | "network_error";

  constructor(options: {
    operation: DiscordRestOperation;
    reason: "http_error" | "timeout" | "network_error";
    statusCode?: number;
  }) {
    super(`Discord REST ${options.operation} failed (${options.reason})`);
    this.name = "DiscordRestError";
    this.operation = options.operation;
    this.reason = options.reason;
    this.statusCode = options.statusCode;
  }
}

export interface DiscordInteractionRestClient {
  editOriginalResponse: (
    applicationId: string,
    interactionToken: string,
    content: string,
  ) => Promise<void>;
  sendPublicFollowUp: (
    applicationId: string,
    interactionToken: string,
    content: string,
  ) => Promise<void>;
}

export interface CreateDiscordRestClientOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const sendWebhookRequest = async (params: {
  fetchFn: typeof fetch;
  timeoutMs: number;
  operation: DiscordRestOperation;
  method: "PATCH" | "POST";
  url: string;
  body: Record<string, unknown>;
}): Promise<void> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const invokeFetch = params.fetchFn;
    let response: Response;
    try {
      response = await invokeFetch(params.url, {
        method: params.method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(params.body),
        signal: controller.signal,
      });
    } catch {
      throw new DiscordRestError({
        operation: params.operation,
        reason: controller.signal.aborted ? "timeout" : "network_error",
      });
    }

    // レスポンスボディは消費してソケットを確実に閉じる（本文は機密保護のためログに出さない）
    try {
      await response.arrayBuffer();
    } catch {
      // ignore body drain error
    }

    if (!response.ok) {
      throw new DiscordRestError({
        operation: params.operation,
        reason: "http_error",
        statusCode: response.status,
      });
    }
  } finally {
    clearTimeout(timer);
  }
};

export const createDiscordInteractionRestClient = (
  options: CreateDiscordRestClientOptions = {},
): DiscordInteractionRestClient => {
  const fetchFn: typeof fetch = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCORD_REST_TIMEOUT_MS;

  return {
    editOriginalResponse: async (applicationId, interactionToken, content) => {
      const url = `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`;
      await sendWebhookRequest({
        fetchFn,
        timeoutMs,
        operation: "edit_original",
        method: "PATCH",
        url,
        body: {
          content: truncateDiscordMessage(content),
        },
      });
    },

    sendPublicFollowUp: async (applicationId, interactionToken, content) => {
      const url = `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}`;
      // flags: 64 を付けないことで通常メッセージとしてチャンネルへ公開する（allowed_mentions.parse: [] で意図しないメンションを防止）
      await sendWebhookRequest({
        fetchFn,
        timeoutMs,
        operation: "public_followup",
        method: "POST",
        url,
        body: {
          content: truncateDiscordMessage(content),
          allowed_mentions: { parse: [] },
        },
      });
    },
  };
};

import type { CreatePostInput, PostResponse } from "@logeek/shared";
import { Hono, type Context } from "hono";
import { hasInteractionPermission } from "../guards/permission-guard";
import {
  BackendApiError,
  createBackendClient,
  UNKNOWN_REGISTRATION_MESSAGE,
  type BackendClient,
} from "../services/backend-client";
import { readBotWorkerConfig, type BotWorkerRawBindings } from "./config";
import {
  createDiscordInteractionRestClient,
  DiscordRestError,
  type DiscordInteractionRestClient,
} from "./discord-rest";
import {
  APPLICATION_COMMAND_TYPE,
  discordInteractionSchema,
  EPHEMERAL_FLAG,
  INTERACTION_RESPONSE_TYPE,
  INTERACTION_TYPE,
  type ModalSubmitInteractionPayload,
} from "./discord-types";
import {
  buildRegisterModalData,
  extractRegisterModalFields,
  formatRegisteredPostMessage,
  parseRegisterModalInput,
  REGISTER_COMMAND_NAME,
  REGISTER_MODAL_CUSTOM_ID,
  truncateDiscordMessage,
} from "./register-modal";
import {
  DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS,
  verifyDiscordRequestSignature,
} from "./verify-signature";

export const PERMISSION_DENIED_MESSAGE = "この操作を実行する権限がありません。";
export const REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE =
  "作品は登録されましたが、チャンネルへの公開通知に失敗しました。作品一覧で確認してください。";
export const REGISTERED_EDIT_SUCCESS_MESSAGE = "作品を登録しました。";

const BACKEND_SERVICE_BASE_URL = "https://backend.internal";
const DEFAULT_BACKEND_TIMEOUT_MS = 10_000;
export const MAX_INTERACTION_BYTES = 256 * 1024;

const readInteractionBody = async (request: Request): Promise<Uint8Array | null> => {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();

  const buffer = new Uint8Array(MAX_INTERACTION_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, size);
      if (size + value.byteLength > MAX_INTERACTION_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      buffer.set(value, size);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
};

type RegistrationStatus = "registered" | "not_registered" | "unknown";

const registrationStatusForError = (error: unknown): RegistrationStatus => {
  if (!(error instanceof BackendApiError)) return "unknown";
  if (error.statusCode === 201) return "registered";
  if (error.statusCode === 400 || error.statusCode === 401 || error.statusCode === 403)
    return "not_registered";
  return "unknown";
};

type WorkerBackendClient = BackendClient & { wasReplayed?: () => boolean };

export interface ServiceBindingFetcher {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface BotWorkerBindings extends BotWorkerRawBindings {
  BACKEND?: ServiceBindingFetcher;
}

export interface BotAppDependencies {
  discordRestClient?: DiscordInteractionRestClient;
  createBackendClientFn?: (params: {
    backendBinding: ServiceBindingFetcher;
    internalApiSecret: string;
    interactionId: string;
  }) => WorkerBackendClient;
  nowMs?: () => number;
  maxTimestampSkewSeconds?: number;
  backendTimeoutMs?: number;
}

const buildEphemeralMessageResponse = (content: string) => ({
  type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
  data: {
    content: truncateDiscordMessage(content),
    flags: EPHEMERAL_FLAG,
  },
});

const createServiceBindingBackendClient = (params: {
  backendBinding: ServiceBindingFetcher;
  internalApiSecret: string;
  interactionId: string;
  timeoutMs: number;
}): BackendClient & { wasReplayed: () => boolean } => {
  let replayed = false;
  // 既存 apps/bot/src/services/backend-client.ts を無改変で再利用しつつ、
  // Service Binding 経由通信＋Idempotency-Key ヘッダ付与を行う。
  // ※ Cloudflare Workers (workerd) の fetch は redirect: "error" を未サポートのため
  //    redirect: "manual" へ変換し、3xx 応答を受けたら明示的に拒否して同等セキュリティを維持する。
  const fetchViaServiceBinding: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Idempotency-Key", params.interactionId);
    const workerSafeInit: RequestInit = {
      ...init,
      headers,
      redirect: init?.redirect === "error" ? "manual" : init?.redirect,
    };
    const res = await params.backendBinding.fetch(input, workerSafeInit);
    if (init?.redirect === "error" && res.status >= 300 && res.status < 400) {
      throw new TypeError("Unexpected redirect response from Backend Service Binding");
    }
    replayed = res.headers.get("Idempotency-Replayed") === "true";
    return res;
  };

  const client = createBackendClient({
    baseUrl: BACKEND_SERVICE_BASE_URL,
    internalApiSecret: params.internalApiSecret,
    timeoutMs: params.timeoutMs,
    fetchFn: fetchViaServiceBinding,
  });
  return { ...client, wasReplayed: () => replayed };
};

const safeLogDiscordRestError = (
  phase:
    | "get_original"
    | "edit_original_after_backend_error"
    | "edit_original_after_db_success"
    | "public_followup"
    | "edit_original_followup_fallback",
  registrationStatus: RegistrationStatus,
  error: unknown,
): void => {
  // Interaction Token・Bot Token・Webhook URL・生例外メッセージは一切出力しない
  if (error instanceof DiscordRestError) {
    console.error("Discord webhook notification failed", {
      phase,
      registrationStatus,
      operation: error.operation,
      reason: error.reason,
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
    });
    return;
  }
  console.error("Discord webhook notification failed", {
    phase,
    registrationStatus,
    name: error instanceof Error ? error.name : "UnknownError",
  });
};

const processModalSubmissionAsync = async (params: {
  interaction: ModalSubmitInteractionPayload;
  input: CreatePostInput;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, input, backendClient, discordRest, startedAtMs } = params;
  const appId = interaction.application_id;
  const interactionToken = interaction.token;

  // 503 等では再送ヘッダーがなくても、初回の通知失敗案内が確定済みの場合がある。
  const updateUnresolvedReply = async (status: RegistrationStatus, content: string) => {
    let current: string;
    try {
      current = await discordRest.getOriginalContent(appId, interactionToken);
    } catch (error) {
      safeLogDiscordRestError("get_original", status, error);
      return;
    }
    if (current !== "" && !(current === UNKNOWN_REGISTRATION_MESSAGE && status === "registered"))
      return;
    try {
      await discordRest.editOriginalResponse(appId, interactionToken, content);
    } catch (error) {
      safeLogDiscordRestError(
        status === "registered" && backendClient.wasReplayed?.()
          ? "edit_original_after_db_success"
          : "edit_original_after_backend_error",
        status,
        error,
      );
    }
  };

  let created: PostResponse;
  try {
    created = await backendClient.createPost(input);
  } catch (error: unknown) {
    const registrationStatus = registrationStatusForError(error);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_REGISTRATION_MESSAGE;
    console.error("Backend request or response processing failed during modal submit", {
      registrationStatus,
      ...(error instanceof BackendApiError && error.statusCode !== undefined
        ? { statusCode: error.statusCode }
        : {}),
      ...(error instanceof BackendApiError && error.code ? { code: error.code } : {}),
      elapsedMs: Date.now() - startedAtMs,
    });

    await updateUnresolvedReply(registrationStatus, userMessage);
    return;
  }

  if (backendClient.wasReplayed?.()) {
    await updateUnresolvedReply("registered", REGISTERED_EDIT_SUCCESS_MESSAGE);
    return;
  }
  try {
    await discordRest.editOriginalResponse(
      appId,
      interactionToken,
      REGISTERED_EDIT_SUCCESS_MESSAGE,
    );
  } catch (discordError: unknown) {
    safeLogDiscordRestError("edit_original_after_db_success", "registered", discordError);
    return;
  }

  try {
    await discordRest.sendPublicFollowUp(
      appId,
      interactionToken,
      formatRegisteredPostMessage(created),
    );
    console.log("Discord register interaction completed", {
      registrationStatus: "registered",
      publicNotified: true,
      totalElapsedMs: Date.now() - startedAtMs,
    });
  } catch (discordError: unknown) {
    safeLogDiscordRestError("public_followup", "registered", discordError);
    try {
      await discordRest.editOriginalResponse(
        appId,
        interactionToken,
        REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE,
      );
    } catch (fallbackError: unknown) {
      safeLogDiscordRestError("edit_original_followup_fallback", "registered", fallbackError);
    }
  }
};

const safeWaitUntil = (
  c: Context<{ Bindings: BotWorkerBindings }>,
  promise: Promise<void>,
): void => {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    // テスト環境等で executionCtx が未注入の場合はバックグラウンド実行を継続させる
    void promise;
  }
};

export const createBotApp = (
  deps: BotAppDependencies = {},
): Hono<{ Bindings: BotWorkerBindings }> => {
  const app = new Hono<{ Bindings: BotWorkerBindings }>();
  const discordRest = deps.discordRestClient ?? createDiscordInteractionRestClient();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const maxSkew = deps.maxTimestampSkewSeconds ?? DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS;
  const backendTimeoutMs = deps.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;

  app.get("/health", (c) => {
    return c.json({ ok: true, service: "logeek-bot" }, 200);
  });

  app.post("/interactions", async (c) => {
    const requestStartedAtMs = Date.now();
    const configResult = readBotWorkerConfig(c.env);
    if (!configResult.ok) {
      console.error("Bot Worker configuration incomplete", {
        missingOrInvalid: configResult.missingOrInvalid,
      });
      return c.json(
        {
          error: {
            code: "CONFIG_ERROR",
            message: "Bot Worker の設定が不足しています",
          },
        },
        500,
      );
    }
    const config = configResult.config;

    // 1. JSON パース前に raw body をバイト列で取得し、Ed25519 署名とタイムスタンプ鮮度を検証する
    const rawBody = await readInteractionBody(c.req.raw);
    if (!rawBody) {
      return c.json(
        { error: { code: "PAYLOAD_TOO_LARGE", message: "Interaction too large" } },
        413,
      );
    }

    const verifyResult = await verifyDiscordRequestSignature({
      signatureHex: c.req.header("x-signature-ed25519"),
      timestamp: c.req.header("x-signature-timestamp"),
      rawBody,
      publicKeyHex: config.publicKey,
      nowMs: nowMs(),
      maxTimestampSkewSeconds: maxSkew,
    });

    if (!verifyResult.ok) {
      return c.json(
        {
          error: {
            code: "UNAUTHORIZED",
            message: "Invalid request signature",
          },
        },
        401,
      );
    }

    // 2. 署名検証通過後のみ JSON パースを行う
    let parsedJson: unknown;
    try {
      const bodyText = new TextDecoder().decode(rawBody);
      parsedJson = JSON.parse(bodyText);
    } catch {
      return c.json(
        {
          error: {
            code: "BAD_REQUEST",
            message: "Invalid JSON payload",
          },
        },
        400,
      );
    }

    const interactionParsed = discordInteractionSchema.safeParse(parsedJson);
    if (!interactionParsed.success) {
      return c.json(
        {
          error: {
            code: "BAD_REQUEST",
            message: "Unsupported interaction payload",
          },
        },
        400,
      );
    }
    const interaction = interactionParsed.data;

    // 3. Discord PING (type: 1) → PONG (type: 1)
    if (interaction.type === INTERACTION_TYPE.PING) {
      return c.json({ type: INTERACTION_RESPONSE_TYPE.PONG }, 200);
    }

    // 4. 権限チェック（コマンド実行時・モーダル送信時の双方で実施。DM は guild_id が null のため拒否）
    if (
      interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND ||
      interaction.type === INTERACTION_TYPE.MODAL_SUBMIT
    ) {
      const permitted = hasInteractionPermission(
        {
          guildId: interaction.guild_id ?? null,
          channelId: interaction.channel_id ?? null,
          member: interaction.member ? { roles: interaction.member.roles } : null,
        },
        {
          guildId: config.guildId,
          channelId: config.channelId,
          roleId: config.roleId,
        },
      );

      if (!permitted) {
        return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
      }
    }

    // 5. /register スラッシュコマンド → 即時モーダル応答 (type: 9)
    if (
      interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND &&
      "data" in interaction &&
      "name" in interaction.data &&
      interaction.data.type === APPLICATION_COMMAND_TYPE.CHAT_INPUT &&
      interaction.data.name === REGISTER_COMMAND_NAME
    ) {
      return c.json(
        {
          type: INTERACTION_RESPONSE_TYPE.MODAL,
          data: buildRegisterModalData(),
        },
        200,
      );
    }

    // 6. モーダル送信 (type: 5)
    if (
      interaction.type === INTERACTION_TYPE.MODAL_SUBMIT &&
      "data" in interaction &&
      "custom_id" in interaction.data &&
      interaction.data.custom_id === REGISTER_MODAL_CUSTOM_ID
    ) {
      const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
      const rawFields = extractRegisterModalFields(interaction.data.components, userId);
      const parsedInput = parseRegisterModalInput(rawFields);

      // 入力バリデーション不正時は DB を呼ばず即時エフェメラル応答
      if (!parsedInput.success) {
        return c.json(buildEphemeralMessageResponse(parsedInput.errorMessage), 200);
      }

      const backendBinding = c.env.BACKEND;
      if (!backendBinding) {
        console.error("BACKEND Service Binding is not configured");
        return c.json(buildEphemeralMessageResponse(UNKNOWN_REGISTRATION_MESSAGE), 200);
      }

      const backendClient = deps.createBackendClientFn
        ? deps.createBackendClientFn({
            backendBinding,
            internalApiSecret: config.internalApiSecret,
            interactionId: interaction.id,
          })
        : createServiceBindingBackendClient({
            backendBinding,
            internalApiSecret: config.internalApiSecret,
            interactionId: interaction.id,
            timeoutMs: backendTimeoutMs,
          });

      // DB・Discord 通知処理を ctx.waitUntil へ委譲し、3 秒制限内にエフェメラル defer を即返す
      const asyncWork = processModalSubmissionAsync({
        interaction,
        input: parsedInput.data,
        backendClient,
        discordRest,
        startedAtMs: requestStartedAtMs,
      });
      safeWaitUntil(c, asyncWork);

      return c.json(
        {
          type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            flags: EPHEMERAL_FLAG,
          },
        },
        200,
      );
    }

    return c.json(buildEphemeralMessageResponse("未対応のインタラクションです。"), 200);
  });

  app.notFound((c) => {
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: "指定されたリソースが見つかりません",
        },
      },
      404,
    );
  });

  return app;
};

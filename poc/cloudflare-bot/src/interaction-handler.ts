import type { CreatePostInput, PostResponse } from "@logeek/shared";
import { Hono, type Context } from "hono";
import { hasInteractionPermission } from "../../../apps/bot/src/guards/permission-guard";
import {
  BackendApiError,
  createBackendClient,
  UNKNOWN_REGISTRATION_MESSAGE,
  type BackendClient,
} from "../../../apps/bot/src/services/backend-client";
import { readBotWorkerConfig, type BotWorkerRawBindings } from "./config";
import {
  createDiscordInteractionRestClient,
  DiscordRestError,
  type DiscordInteractionRestClient,
} from "./discord-rest";
import {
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
export const DUPLICATE_INTERACTION_MESSAGE =
  "この登録リクエストはすでに処理中です。二重登録を防ぐため、作品一覧を確認してください。";
export const REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE =
  "作品は登録されましたが、チャンネルへの公開通知に失敗しました。作品一覧で確認してください。";
export const REGISTERED_EDIT_SUCCESS_MESSAGE = "作品を登録しました。";

const BACKEND_SERVICE_BASE_URL = "https://backend.internal/poc/internal";
const DEFAULT_BACKEND_TIMEOUT_MS = 10_000;

export interface ServiceBindingFetcher {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface BotWorkerBindings extends BotWorkerRawBindings {
  BACKEND?: ServiceBindingFetcher;
}

/**
 * 【PoC 用途限定のインメモリ重複検知】
 *
 * 同一 Workers アイソレート内で同一 interaction.id が短時間に再送された場合のみ
 * 重複実行を抑止する。Cloudflare Workers は複数アイソレートへ分散されるため、
 * 本仕組みは本番環境での二重登録防止を保証しない。
 *
 * 本番設計では、モーダル送信ごとの Idempotency-Key と PostgreSQL 側の一意制約による
 * 原子的な重複排除を採用候補とする。
 */
export class PocInMemoryInteractionDeduplicator {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000;
    this.maxEntries = options.maxEntries ?? 1000;
  }

  tryAcquire(interactionId: string, nowMs: number = Date.now()): boolean {
    this.prune(nowMs);
    const existing = this.seen.get(interactionId);
    if (existing !== undefined && existing > nowMs) {
      return false;
    }
    this.seen.set(interactionId, nowMs + this.ttlMs);
    return true;
  }

  private prune(nowMs: number): void {
    for (const [id, expiresAt] of this.seen) {
      if (expiresAt <= nowMs) {
        this.seen.delete(id);
      }
    }
    while (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
  }
}

export interface BotAppDependencies {
  discordRestClient?: DiscordInteractionRestClient;
  createBackendClientFn?: (params: {
    backendBinding: ServiceBindingFetcher;
    internalApiSecret: string;
    interactionId: string;
  }) => BackendClient;
  deduplicator?: PocInMemoryInteractionDeduplicator;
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
}): BackendClient => {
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
    return res;
  };

  return createBackendClient({
    baseUrl: BACKEND_SERVICE_BASE_URL,
    internalApiSecret: params.internalApiSecret,
    timeoutMs: params.timeoutMs,
    fetchFn: fetchViaServiceBinding,
  });
};

const safeLogDiscordRestError = (
  phase:
    | "edit_original_after_db_error"
    | "edit_original_after_db_success"
    | "public_followup"
    | "edit_original_followup_fallback",
  dbRegistered: boolean,
  error: unknown,
): void => {
  // Interaction Token・Bot Token・Webhook URL・生例外メッセージは一切出力しない
  if (error instanceof DiscordRestError) {
    console.error("Discord webhook notification failed", {
      phase,
      dbRegistered,
      operation: error.operation,
      reason: error.reason,
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
    });
    return;
  }
  console.error("Discord webhook notification failed", {
    phase,
    dbRegistered,
    name: error instanceof Error ? error.name : "UnknownError",
  });
};

const processModalSubmissionAsync = async (params: {
  interaction: ModalSubmitInteractionPayload;
  input: CreatePostInput;
  backendClient: BackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, input, backendClient, discordRest, startedAtMs } = params;
  const appId = interaction.application_id;
  const interactionToken = interaction.token;

  let created: PostResponse;
  try {
    created = await backendClient.createPost(input);
  } catch (error: unknown) {
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_REGISTRATION_MESSAGE;
    console.error("Backend post creation failed during modal submit", {
      dbRegistered: false,
      ...(error instanceof BackendApiError && error.statusCode !== undefined
        ? { statusCode: error.statusCode }
        : {}),
      ...(error instanceof BackendApiError && error.code ? { code: error.code } : {}),
      elapsedMs: Date.now() - startedAtMs,
    });

    try {
      await discordRest.editOriginalResponse(appId, interactionToken, userMessage);
    } catch (discordError: unknown) {
      safeLogDiscordRestError("edit_original_after_db_error", false, discordError);
    }
    return;
  }

  // ここから先は DB 登録成功済み（dbRegistered: true）。Discord 通知失敗と DB 失敗を明確に区別する。
  try {
    await discordRest.editOriginalResponse(
      appId,
      interactionToken,
      REGISTERED_EDIT_SUCCESS_MESSAGE,
    );
  } catch (discordError: unknown) {
    safeLogDiscordRestError("edit_original_after_db_success", true, discordError);
    return;
  }

  try {
    await discordRest.sendPublicFollowUp(
      appId,
      interactionToken,
      formatRegisteredPostMessage(created),
    );
    console.log("Discord register interaction completed", {
      dbRegistered: true,
      publicNotified: true,
      totalElapsedMs: Date.now() - startedAtMs,
    });
  } catch (discordError: unknown) {
    safeLogDiscordRestError("public_followup", true, discordError);
    try {
      await discordRest.editOriginalResponse(
        appId,
        interactionToken,
        REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE,
      );
    } catch (fallbackError: unknown) {
      safeLogDiscordRestError("edit_original_followup_fallback", true, fallbackError);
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
  const deduplicator = deps.deduplicator ?? new PocInMemoryInteractionDeduplicator();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const maxSkew = deps.maxTimestampSkewSeconds ?? DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS;
  const backendTimeoutMs = deps.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;

  app.get("/health", (c) => {
    return c.json({ ok: true, service: "logeek-bot-poc" }, 200);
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
    const rawBuffer = await c.req.arrayBuffer();
    const rawBody = new Uint8Array(rawBuffer);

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

      // PoC 用途限定の同一アイソレート内重複検知（本番保証ではない）
      if (!deduplicator.tryAcquire(interaction.id, nowMs())) {
        return c.json(buildEphemeralMessageResponse(DUPLICATE_INTERACTION_MESSAGE), 200);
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

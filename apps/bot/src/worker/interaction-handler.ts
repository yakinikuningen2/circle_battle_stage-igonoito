import {
  postIdSchema,
  type CreatePostInput,
  type OwnedPostResponse,
  type PostResponse,
  type UpdatePostInput,
  type UpsertAuthorProfileInput,
} from "@logeek/shared";
import { Hono, type Context } from "hono";
import {
  GACHA_COMMAND_NAME,
  CHALLENGE_COMMAND_NAME,
  GACHA_PREFIX,
  processGacha,
  webGachaLink,
  activeChallenge,
} from "./gacha";
import {
  buildAuthorPostSelectPayload,
  buildDeleteConfirmationPayload,
  buildEditPostModalData,
  buildPostActionPanelPayload,
  EDIT_COMMAND_NAME,
  extractEditModalFields,
  formatDeletedPostMessage,
  formatUpdatedPostMessage,
  parseEditComponentCustomId,
  parseEditModalCustomId,
  parseEditModalInput,
} from "../commands/edit";
import {
  buildProfileModalData,
  buildRegisteredProfilePanelPayload,
  extractProfileModalFields,
  formatSavedProfileMessage,
  parseProfileModalInput,
  PROFILE_COMMAND_NAME,
  PROFILE_MODAL_CUSTOM_ID,
  PROFILE_OPEN_MODAL_CUSTOM_ID,
  resolveDiscordDisplayName,
} from "../commands/profile";
import { hasInteractionPermission } from "../guards/permission-guard";
import {
  BackendApiError,
  createBackendClient,
  UNKNOWN_DELETE_MESSAGE,
  UNKNOWN_FETCH_POSTS_MESSAGE,
  UNKNOWN_PROFILE_FETCH_MESSAGE,
  UNKNOWN_PROFILE_SAVE_MESSAGE,
  UNKNOWN_REGISTRATION_MESSAGE,
  UNKNOWN_UPDATE_MESSAGE,
  type BackendClient,
} from "../services/backend-client";
import { readBotWorkerConfig, type BotWorkerRawBindings } from "./config";
import {
  createDiscordInteractionRestClient,
  DiscordRestError,
  type DiscordInteractionRestClient,
  type DiscordWebhookEditPayload,
} from "./discord-rest";
import {
  APPLICATION_COMMAND_TYPE,
  DISCORD_COMPONENT_TYPE,
  discordInteractionSchema,
  EPHEMERAL_FLAG,
  INTERACTION_RESPONSE_TYPE,
  INTERACTION_TYPE,
  type ApplicationCommandInteractionPayload,
  type MessageComponentInteractionPayload,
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
const DEFAULT_MODAL_PREFILL_TIMEOUT_MS = 1_800;
export const MAX_INTERACTION_BYTES = 256 * 1024;
export const INVALID_POST_ID_MESSAGE = "指定された作品IDが不正です。";
export const EDIT_DELETE_CANCELLED_MESSAGE = "削除をキャンセルしました。";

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
  modalPrefillTimeoutMs?: number;
}

const buildEphemeralMessageResponse = (content: string) => ({
  type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
  data: {
    content: truncateDiscordMessage(content),
    flags: EPHEMERAL_FLAG,
  },
});

const buildUpdateMessageResponse = (payload: DiscordWebhookEditPayload) => ({
  type: INTERACTION_RESPONSE_TYPE.UPDATE_MESSAGE,
  data: {
    content: truncateDiscordMessage(payload.content),
    components: payload.components ?? [],
    allowed_mentions: { parse: [] },
  },
});

const isCreatePostRequest = (input: RequestInfo | URL, init?: RequestInit): boolean => {
  if ((init?.method ?? "GET").toUpperCase() !== "POST") return false;
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(rawUrl).pathname.endsWith("/api/posts");
  } catch {
    return false;
  }
};

const createServiceBindingBackendClient = (params: {
  backendBinding: ServiceBindingFetcher;
  internalApiSecret: string;
  interactionId: string;
  timeoutMs: number;
}): BackendClient & { wasReplayed: () => boolean } => {
  let replayed = false;
  // 既存 apps/bot/src/services/backend-client.ts を再利用しつつ、
  // Service Binding 経由通信＋POST /api/posts への Idempotency-Key ヘッダ付与を行う。
  // ※ Cloudflare Workers (workerd) の fetch は redirect: "error" を未サポートのため
  //    redirect: "manual" へ変換し、3xx 応答を受けたら明示的に拒否して同等セキュリティを維持する。
  const fetchViaServiceBinding: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    if (isCreatePostRequest(input, init)) {
      headers.set("Idempotency-Key", params.interactionId);
    }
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

  const successMessage = created.prompt
    ? "🎉 作品を登録し、お題への挑戦を完了しました！ `/gacha` で次のお題を引けます。"
    : REGISTERED_EDIT_SUCCESS_MESSAGE;
  if (backendClient.wasReplayed?.()) {
    await updateUnresolvedReply("registered", successMessage);
    return;
  }
  try {
    await discordRest.editOriginalResponse(appId, interactionToken, successMessage);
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

const safeLogEditFlowError = (
  action:
    | "list_author_posts"
    | "get_owned_post"
    | "update_post"
    | "delete_post"
    | "get_author_profile"
    | "upsert_author_profile"
    | "edit_original_reply",
  error: unknown,
  startedAtMs: number,
): void => {
  if (error instanceof BackendApiError) {
    console.error("Backend request failed during edit flow", {
      action,
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
      ...(error.code ? { code: error.code } : {}),
      elapsedMs: Date.now() - startedAtMs,
    });
    return;
  }
  if (error instanceof DiscordRestError) {
    console.error("Discord webhook edit failed during edit flow", {
      action,
      operation: error.operation,
      reason: error.reason,
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
      elapsedMs: Date.now() - startedAtMs,
    });
    return;
  }
  console.error("Unexpected error during edit flow", {
    action,
    name: error instanceof Error ? error.name : "UnknownError",
    elapsedMs: Date.now() - startedAtMs,
  });
};

const safeEditOriginalPayload = async (
  discordRest: DiscordInteractionRestClient,
  applicationId: string,
  interactionToken: string,
  payload: DiscordWebhookEditPayload,
  startedAtMs: number,
): Promise<void> => {
  try {
    await discordRest.editOriginalResponse(applicationId, interactionToken, payload);
  } catch (error: unknown) {
    safeLogEditFlowError("edit_original_reply", error, startedAtMs);
  }
};

const processListAuthorPostsAsync = async (params: {
  interaction: ApplicationCommandInteractionPayload | MessageComponentInteractionPayload;
  userId: string;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, userId, backendClient, discordRest, startedAtMs } = params;
  try {
    const result = await backendClient.listAuthorPosts({ authorDiscordId: userId });
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      buildAuthorPostSelectPayload(result.posts, result.hasMore),
      startedAtMs,
    );
  } catch (error: unknown) {
    safeLogEditFlowError("list_author_posts", error, startedAtMs);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_FETCH_POSTS_MESSAGE;
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: userMessage, components: [] },
      startedAtMs,
    );
  }
};

const processShowOwnedPostPanelAsync = async (params: {
  interaction: MessageComponentInteractionPayload;
  postId: string;
  userId: string;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
  mode: "actions" | "delete_confirm";
}): Promise<void> => {
  const { interaction, postId, userId, backendClient, discordRest, startedAtMs, mode } = params;
  try {
    const post = await backendClient.getOwnedPost(postId, { authorDiscordId: userId });
    const payload =
      mode === "delete_confirm"
        ? buildDeleteConfirmationPayload(post)
        : buildPostActionPanelPayload(post);
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      payload,
      startedAtMs,
    );
  } catch (error: unknown) {
    safeLogEditFlowError("get_owned_post", error, startedAtMs);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_FETCH_POSTS_MESSAGE;
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: userMessage, components: [] },
      startedAtMs,
    );
  }
};

const processToggleStatusAsync = async (params: {
  interaction: MessageComponentInteractionPayload;
  postId: string;
  nextStatus: "wip" | "published";
  userId: string;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, postId, nextStatus, userId, backendClient, discordRest, startedAtMs } =
    params;
  try {
    const updated = await backendClient.updatePost(postId, {
      status: nextStatus,
      authorDiscordId: userId,
    });
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      buildPostActionPanelPayload(updated, "公開ステータスを更新しました。"),
      startedAtMs,
    );
  } catch (error: unknown) {
    safeLogEditFlowError("update_post", error, startedAtMs);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_UPDATE_MESSAGE;
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: userMessage, components: [] },
      startedAtMs,
    );
  }
};

const processDeletePostAsync = async (params: {
  interaction: MessageComponentInteractionPayload;
  postId: string;
  userId: string;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, postId, userId, backendClient, discordRest, startedAtMs } = params;
  try {
    await backendClient.deletePost(postId, { authorDiscordId: userId });
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: formatDeletedPostMessage(), components: [] },
      startedAtMs,
    );
  } catch (error: unknown) {
    safeLogEditFlowError("delete_post", error, startedAtMs);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_DELETE_MESSAGE;
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: userMessage, components: [] },
      startedAtMs,
    );
  }
};

const processEditModalSubmissionAsync = async (params: {
  interaction: ModalSubmitInteractionPayload;
  postId: string;
  input: UpdatePostInput;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, postId, input, backendClient, discordRest, startedAtMs } = params;
  try {
    const updated = await backendClient.updatePost(postId, input);
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: formatUpdatedPostMessage(updated) },
      startedAtMs,
    );
  } catch (error: unknown) {
    safeLogEditFlowError("update_post", error, startedAtMs);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_UPDATE_MESSAGE;
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: userMessage },
      startedAtMs,
    );
  }
};

const processProfileModalSubmissionAsync = async (params: {
  interaction: ModalSubmitInteractionPayload;
  input: UpsertAuthorProfileInput;
  backendClient: WorkerBackendClient;
  discordRest: DiscordInteractionRestClient;
  startedAtMs: number;
}): Promise<void> => {
  const { interaction, input, backendClient, discordRest, startedAtMs } = params;
  try {
    const saved = await backendClient.upsertAuthorProfile(input);
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: formatSavedProfileMessage(saved) },
      startedAtMs,
    );
  } catch (error: unknown) {
    safeLogEditFlowError("upsert_author_profile", error, startedAtMs);
    const userMessage =
      error instanceof BackendApiError ? error.userMessage : UNKNOWN_PROFILE_SAVE_MESSAGE;
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      { content: userMessage },
      startedAtMs,
    );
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
  const modalPrefillTimeoutMs = deps.modalPrefillTimeoutMs ?? DEFAULT_MODAL_PREFILL_TIMEOUT_MS;

  const resolveBackendClient = (
    backendBinding: ServiceBindingFetcher,
    internalApiSecret: string,
    interactionId: string,
  ): WorkerBackendClient =>
    deps.createBackendClientFn
      ? deps.createBackendClientFn({
          backendBinding,
          internalApiSecret,
          interactionId,
        })
      : createServiceBindingBackendClient({
          backendBinding,
          internalApiSecret,
          interactionId,
          timeoutMs: backendTimeoutMs,
        });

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

    // 4. 権限チェック（コマンド・コンポーネント・モーダル送信のすべてで実施。DM は guild_id が null のため拒否）
    if (
      interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND ||
      interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT ||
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

    // Activityは既存の署名・ギルド・チャンネル・ロール検証を通った操作からだけ起動する。
    if (
      interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND &&
      "data" in interaction &&
      "name" in interaction.data &&
      (interaction.data.type === APPLICATION_COMMAND_TYPE.PRIMARY_ENTRY_POINT ||
        (interaction.data.type === APPLICATION_COMMAND_TYPE.CHAT_INPUT &&
          interaction.data.name === "gacha-activity"))
    ) {
      if (interaction.application_id !== config.clientId || !interaction.member?.user?.id) {
        return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
      }
      if (!config.gachaActivityEnabled) {
        return c.json(
          buildEphemeralMessageResponse(
            "お題ガチャのActivityは現在無効です。挑戦は /gacha を使ってください。",
          ),
          200,
        );
      }
      return c.json({ type: INTERACTION_RESPONSE_TYPE.LAUNCH_ACTIVITY }, 200);
    }

    // Discord署名と操作権限の検証後だけ、本人専用パネルを作成・更新する。
    if (
      (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND &&
        "data" in interaction &&
        "name" in interaction.data &&
        interaction.data.type === APPLICATION_COMMAND_TYPE.CHAT_INPUT &&
        [GACHA_COMMAND_NAME, CHALLENGE_COMMAND_NAME].includes(interaction.data.name)) ||
      (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT &&
        "data" in interaction &&
        "custom_id" in interaction.data &&
        interaction.data.component_type === DISCORD_COMPONENT_TYPE.BUTTON &&
        interaction.data.custom_id.startsWith(GACHA_PREFIX))
    ) {
      const discordId = interaction.member?.user?.id;
      if (!discordId || interaction.application_id !== config.clientId)
        return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
      // The link contains no user credentials. Launching does not draw or register anything.
      if ("name" in interaction.data && interaction.data.name === GACHA_COMMAND_NAME) {
        return c.json(
          {
            type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {
              ...webGachaLink(config.gachaUrl),
              flags: EPHEMERAL_FLAG,
              allowed_mentions: { parse: [] },
            },
          },
          200,
        );
      }
      const binding = c.env.BACKEND;
      if (!binding)
        return c.json(
          buildEphemeralMessageResponse("この機能を利用できません。時間をおいてお試しください。"),
          200,
        );
      const customId = "custom_id" in interaction.data ? interaction.data.custom_id : undefined;
      if (customId && !customId.startsWith(GACHA_PREFIX + discordId + ":"))
        return c.json(
          buildEphemeralMessageResponse("このボタンはコマンドを実行した本人だけが操作できます。"),
          200,
        );
      const input = "name" in interaction.data ? interaction.data.name : interaction.data.custom_id;
      const task = processGacha(
        binding,
        config.internalApiSecret,
        discordId,
        interaction.id,
        input,
        config.gachaUrl,
      );
      safeWaitUntil(
        c,
        task.then((payload) =>
          safeEditOriginalPayload(
            discordRest,
            interaction.application_id,
            interaction.token,
            payload,
            requestStartedAtMs,
          ),
        ),
      );
      return customId
        ? c.json({ type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE }, 200)
        : c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
              data: { flags: EPHEMERAL_FLAG },
            },
            200,
          );
    }

    // 5. スラッシュコマンド (type: 2)
    if (
      interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND &&
      "data" in interaction &&
      "name" in interaction.data &&
      interaction.data.type === APPLICATION_COMMAND_TYPE.CHAT_INPUT
    ) {
      if (interaction.data.name === REGISTER_COMMAND_NAME) {
        let challengeId: string | undefined;
        if (interaction.data.options?.some((o) => o.name === "challenge" && o.value === true)) {
          const user = interaction.member?.user?.id;
          if (!user || !c.env.BACKEND)
            return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
          try {
            // Reserve time to serialize and deliver the modal within Discord's initial deadline.
            const remaining = 2400 - (Date.now() - requestStartedAtMs);
            if (remaining <= 0) throw new Error("Modal deadline");
            const challenge = await activeChallenge(
              c.env.BACKEND,
              config.internalApiSecret,
              user,
              Math.min(remaining, modalPrefillTimeoutMs),
            );
            if (!challenge)
              return c.json(
                buildEphemeralMessageResponse(
                  "挑戦中のお題がありません。/challenge で確認してください。",
                ),
                200,
              );
            challengeId = challenge.id;
          } catch {
            return c.json(
              buildEphemeralMessageResponse(
                "挑戦状況を確認できませんでした。時間をおいて再度お試しください。",
              ),
              200,
            );
          }
        }
        return c.json(
          {
            type: INTERACTION_RESPONSE_TYPE.MODAL,
            data: buildRegisterModalData(challengeId),
          },
          200,
        );
      }

      if (interaction.data.name === EDIT_COMMAND_NAME) {
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        if (!userId) {
          return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
        }

        const backendBinding = c.env.BACKEND;
        if (!backendBinding) {
          console.error("BACKEND Service Binding is not configured");
          return c.json(buildEphemeralMessageResponse(UNKNOWN_FETCH_POSTS_MESSAGE), 200);
        }

        const backendClient = resolveBackendClient(
          backendBinding,
          config.internalApiSecret,
          interaction.id,
        );
        safeWaitUntil(
          c,
          processListAuthorPostsAsync({
            interaction,
            userId,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );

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

      if (interaction.data.name === PROFILE_COMMAND_NAME) {
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        if (!userId) {
          return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
        }

        const backendBinding = c.env.BACKEND;
        if (!backendBinding) {
          console.error("BACKEND Service Binding is not configured");
          return c.json(buildEphemeralMessageResponse(UNKNOWN_PROFILE_FETCH_MESSAGE), 200);
        }

        const backendClient = resolveBackendClient(
          backendBinding,
          config.internalApiSecret,
          interaction.id,
        );

        try {
          const lookup = await backendClient.getAuthorProfile(
            { discordUserId: userId },
            { timeoutMs: modalPrefillTimeoutMs },
          );
          if (lookup.registered) {
            const panel = buildRegisteredProfilePanelPayload(lookup.profile);
            return c.json(
              {
                type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: panel.content,
                  components: panel.components,
                  flags: EPHEMERAL_FLAG,
                  allowed_mentions: { parse: [] },
                },
              },
              200,
            );
          }

          return c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.MODAL,
              data: buildProfileModalData({
                fallbackDisplayName: resolveDiscordDisplayName(interaction),
              }),
            },
            200,
          );
        } catch (error: unknown) {
          safeLogEditFlowError("get_author_profile", error, requestStartedAtMs);
          const userMessage =
            error instanceof BackendApiError ? error.userMessage : UNKNOWN_PROFILE_FETCH_MESSAGE;
          return c.json(buildEphemeralMessageResponse(userMessage), 200);
        }
      }
    }

    // 6. コンポーネント操作 (type: 3: Select Menu / Buttons)
    if (
      interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT &&
      "data" in interaction &&
      "custom_id" in interaction.data
    ) {
      if (interaction.data.custom_id === PROFILE_OPEN_MODAL_CUSTOM_ID) {
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        if (!userId) {
          return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
        }

        const backendBinding = c.env.BACKEND;
        if (!backendBinding) {
          console.error("BACKEND Service Binding is not configured");
          return c.json(buildEphemeralMessageResponse(UNKNOWN_PROFILE_FETCH_MESSAGE), 200);
        }

        const backendClient = resolveBackendClient(
          backendBinding,
          config.internalApiSecret,
          interaction.id,
        );

        try {
          const lookup = await backendClient.getAuthorProfile(
            { discordUserId: userId },
            { timeoutMs: modalPrefillTimeoutMs },
          );
          return c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.MODAL,
              data: buildProfileModalData({
                existingProfile: lookup.registered ? lookup.profile : null,
                fallbackDisplayName: resolveDiscordDisplayName(interaction),
              }),
            },
            200,
          );
        } catch (error: unknown) {
          safeLogEditFlowError("get_author_profile", error, requestStartedAtMs);
          const userMessage =
            error instanceof BackendApiError ? error.userMessage : UNKNOWN_PROFILE_FETCH_MESSAGE;
          return c.json(buildEphemeralMessageResponse(userMessage), 200);
        }
      }

      const action = parseEditComponentCustomId(interaction.data.custom_id);
      if (!action) {
        if (interaction.data.custom_id.startsWith("edit-post-")) {
          return c.json(buildEphemeralMessageResponse(INVALID_POST_ID_MESSAGE), 200);
        }
        return c.json(buildEphemeralMessageResponse("未対応のインタラクションです。"), 200);
      }

      if (action.kind === "cancel_delete") {
        return c.json(
          buildUpdateMessageResponse({
            content: EDIT_DELETE_CANCELLED_MESSAGE,
            components: [],
          }),
          200,
        );
      }

      const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
      if (!userId) {
        return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
      }

      const backendBinding = c.env.BACKEND;
      if (!backendBinding) {
        console.error("BACKEND Service Binding is not configured");
        const fallbackMessage =
          action.kind === "confirm_delete"
            ? UNKNOWN_DELETE_MESSAGE
            : action.kind === "toggle_status"
              ? UNKNOWN_UPDATE_MESSAGE
              : UNKNOWN_FETCH_POSTS_MESSAGE;
        return c.json(buildEphemeralMessageResponse(fallbackMessage), 200);
      }

      const backendClient = resolveBackendClient(
        backendBinding,
        config.internalApiSecret,
        interaction.id,
      );

      if (action.kind === "back_to_list") {
        safeWaitUntil(
          c,
          processListAuthorPostsAsync({
            interaction,
            userId,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );
        return c.json({ type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE }, 200);
      }

      if (action.kind === "select_post") {
        const selectedRaw = interaction.data.values?.[0] ?? "";
        const parsedId = postIdSchema.safeParse(selectedRaw);
        if (!parsedId.success) {
          return c.json(
            buildUpdateMessageResponse({
              content: INVALID_POST_ID_MESSAGE,
              components: [],
            }),
            200,
          );
        }
        safeWaitUntil(
          c,
          processShowOwnedPostPanelAsync({
            interaction,
            postId: parsedId.data.toLowerCase(),
            userId,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
            mode: "actions",
          }),
        );
        return c.json({ type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE }, 200);
      }

      if (action.kind === "open_modal") {
        // MODAL 応答は defer 不可のため短いタイムアウトで所有確認＋現在値取得を行い、
        // 403/404 等の明確な拒否は即返し、通信遅延時のみ部分更新モーダルへフォールバックして 3 秒制限を守る。
        let existingPost: OwnedPostResponse | undefined;
        try {
          existingPost = await backendClient.getOwnedPost(
            action.postId,
            { authorDiscordId: userId },
            { timeoutMs: modalPrefillTimeoutMs },
          );
        } catch (error: unknown) {
          safeLogEditFlowError("get_owned_post", error, requestStartedAtMs);
          if (
            error instanceof BackendApiError &&
            (error.statusCode === 400 ||
              error.statusCode === 401 ||
              error.statusCode === 403 ||
              error.statusCode === 404)
          ) {
            return c.json(buildEphemeralMessageResponse(error.userMessage), 200);
          }
          existingPost = undefined;
        }

        return c.json(
          {
            type: INTERACTION_RESPONSE_TYPE.MODAL,
            data: buildEditPostModalData(action.postId, existingPost),
          },
          200,
        );
      }

      if (action.kind === "toggle_status") {
        safeWaitUntil(
          c,
          processToggleStatusAsync({
            interaction,
            postId: action.postId,
            nextStatus: action.nextStatus,
            userId,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );
        return c.json({ type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE }, 200);
      }

      if (action.kind === "ask_delete") {
        safeWaitUntil(
          c,
          processShowOwnedPostPanelAsync({
            interaction,
            postId: action.postId,
            userId,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
            mode: "delete_confirm",
          }),
        );
        return c.json({ type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE }, 200);
      }

      if (action.kind === "confirm_delete") {
        safeWaitUntil(
          c,
          processDeletePostAsync({
            interaction,
            postId: action.postId,
            userId,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );
        return c.json({ type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE }, 200);
      }
    }

    // 7. モーダル送信 (type: 5)
    if (
      interaction.type === INTERACTION_TYPE.MODAL_SUBMIT &&
      "data" in interaction &&
      "custom_id" in interaction.data
    ) {
      const [modalId, challengeId, ...extra] = interaction.data.custom_id.split(":");
      if (modalId === REGISTER_MODAL_CUSTOM_ID) {
        if (
          extra.length ||
          (challengeId !== undefined && !postIdSchema.safeParse(challengeId).success)
        )
          return c.json(
            buildEphemeralMessageResponse("無効な登録画面です。/register を実行し直してください。"),
            200,
          );
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        const rawFields = extractRegisterModalFields(interaction.data.components, userId);
        const parsedInput = parseRegisterModalInput(rawFields, { challengeId });

        // 入力バリデーション不正時は DB を呼ばず即時エフェメラル応答
        if (!parsedInput.success) {
          return c.json(buildEphemeralMessageResponse(parsedInput.errorMessage), 200);
        }

        const backendBinding = c.env.BACKEND;
        if (!backendBinding) {
          console.error("BACKEND Service Binding is not configured");
          return c.json(buildEphemeralMessageResponse(UNKNOWN_REGISTRATION_MESSAGE), 200);
        }

        const backendClient = resolveBackendClient(
          backendBinding,
          config.internalApiSecret,
          interaction.id,
        );

        // DB・Discord 通知処理を ctx.waitUntil へ委譲し、3 秒制限内にエフェメラル defer を即返す
        const asyncWork = processModalSubmissionAsync({
          interaction,
          input: { ...parsedInput.data, ...(challengeId ? { challengeId } : {}) },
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

      const editModalTarget = parseEditModalCustomId(interaction.data.custom_id);
      if (editModalTarget) {
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        const rawFields = extractEditModalFields(interaction.data.components, userId);
        const parsedInput = parseEditModalInput(
          rawFields,
          editModalTarget.mode,
          editModalTarget.baseline,
        );

        if (!parsedInput.success) {
          return c.json(buildEphemeralMessageResponse(parsedInput.errorMessage), 200);
        }

        const backendBinding = c.env.BACKEND;
        if (!backendBinding) {
          console.error("BACKEND Service Binding is not configured");
          return c.json(buildEphemeralMessageResponse(UNKNOWN_UPDATE_MESSAGE), 200);
        }

        const backendClient = resolveBackendClient(
          backendBinding,
          config.internalApiSecret,
          interaction.id,
        );

        safeWaitUntil(
          c,
          processEditModalSubmissionAsync({
            interaction,
            postId: editModalTarget.postId,
            input: parsedInput.data,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );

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

      if (interaction.data.custom_id === PROFILE_MODAL_CUSTOM_ID) {
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        const rawFields = extractProfileModalFields(interaction.data.components, userId);
        const parsedInput = parseProfileModalInput(rawFields);

        if (!parsedInput.success) {
          return c.json(buildEphemeralMessageResponse(parsedInput.errorMessage), 200);
        }

        const backendBinding = c.env.BACKEND;
        if (!backendBinding) {
          console.error("BACKEND Service Binding is not configured");
          return c.json(buildEphemeralMessageResponse(UNKNOWN_PROFILE_SAVE_MESSAGE), 200);
        }

        const backendClient = resolveBackendClient(
          backendBinding,
          config.internalApiSecret,
          interaction.id,
        );

        safeWaitUntil(
          c,
          processProfileModalSubmissionAsync({
            interaction,
            input: parsedInput.data,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );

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

      if (interaction.data.custom_id.startsWith("edit-post-modal:")) {
        return c.json(buildEphemeralMessageResponse(INVALID_POST_ID_MESSAGE), 200);
      }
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

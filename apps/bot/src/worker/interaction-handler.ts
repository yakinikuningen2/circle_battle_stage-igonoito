import {
  postIdSchema,
  type CreatePostInput,
  type OwnedPostResponse,
  type PostResponse,
  type PostTeam,
  type UpdatePostInput,
  type UpsertAuthorProfileInput,
} from "@logeek/shared";
import { Hono, type Context } from "hono";
import {
  GACHA_COMMAND_NAME,
  CHALLENGE_COMMAND_NAME,
  GACHA_PREFIX,
  processGacha,
  activeChallenge,
} from "./gacha";
import {
  buildAuthorPostSelectPayload,
  buildEditPostModalData,
  buildPostActionPanelPayload,
  EDIT_COMMAND_NAME,
  extractEditModalFields,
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
  buildRegisterStatusChoices,
  buildSingleRegisterModal,
  buildRegisterModalData,
  extractRegisterModalFields,
  formatRegisteredPostMessage,
  parseInlineRegisterChoice,
  parseInlineRegisterTeam,
  parseSeparateRegisterTeam,
  REGISTER_SINGLE_MODAL_PREFIX,
  parseRegisterChoice,
  parseRegisterModalInput,
  REGISTER_CHOICE_PREFIX,
  REGISTER_COMMAND_NAME,
  REGISTER_INLINE_PREFIX,
  REGISTER_MODAL_CUSTOM_ID,
  REGISTER_STATUS_PREFIX,
  truncateDiscordMessage,
} from "./register-modal";
import {
  draftAction,
  draftPanel,
  memberField,
  memberModal,
  parseDraftId,
  validTeamText,
  type RegisterDraftBinding,
} from "./register-draft";
import {
  buildTeamPreview,
  parseTeamChoice,
  parseTeamOptions,
  TEAM_BUTTON_PREFIX,
  TEAM_MODAL_PREFIX,
  teamModalId,
  verifyTeamPreview,
} from "./register-team";
import {
  DEFAULT_MAX_TIMESTAMP_SKEW_SECONDS,
  verifyDiscordRequestSignature,
} from "./verify-signature";

export const PERMISSION_DENIED_MESSAGE = "この操作を実行する権限がありません。";
export const REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE =
  "作品は登録されましたが、チャンネルへの公開通知に失敗しました。作品一覧で確認してください。";
export const REGISTERED_EDIT_SUCCESS_MESSAGE =
  "作品を登録しました。チームで作った作品は、LOGの作品詳細から「作品を編集」でチーム名を追加できます。";

const BACKEND_SERVICE_BASE_URL = "https://backend.internal";
const DEFAULT_BACKEND_TIMEOUT_MS = 10_000;
const DEFAULT_MODAL_PREFILL_TIMEOUT_MS = 1_800;
export const MAX_INTERACTION_BYTES = 256 * 1024;
export const INVALID_POST_ID_MESSAGE = "指定された作品IDが不正です。";
const REMOVED_EDIT_ACTION_MESSAGE =
  "この操作は利用できません。編集するには `/edit` を開き直してください。";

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
  if (
    error.statusCode === 409 &&
    (error.code === "DUPLICATE_POST_URL" || error.code === "CHALLENGE_POST_NOT_PUBLISHED")
  )
    return "not_registered";
  return "unknown";
};

type WorkerBackendClient = BackendClient & { wasReplayed?: () => boolean };

export interface ServiceBindingFetcher {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

export interface BotWorkerBindings extends BotWorkerRawBindings {
  BACKEND?: ServiceBindingFetcher;
  REGISTER_DRAFTS?: RegisterDraftBinding;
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
  interaction: Pick<ModalSubmitInteractionPayload, "application_id" | "token">;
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
      error instanceof BackendApiError
        ? error.code === "DUPLICATE_POST_URL" && input.team && input.challengeId
          ? "同じURLの作品があるため、既存作品のチーム情報や挑戦は変更されませんでした。チームは作品詳細で編集し、お題への紐付けはチーム情報なしで登録し直してください。"
          : error.userMessage
        : UNKNOWN_REGISTRATION_MESSAGE;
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

  const completedExistingPost =
    input.challengeId !== undefined && created.completedExistingPost === true;
  const successMessage = completedExistingPost
    ? "🎉 既存の作品でお題への挑戦を完了しました！ `/gacha` で次のお題を引けます。"
    : created.prompt
      ? "🎉 作品を登録し、お題への挑戦を完了しました！ `/gacha` で次のお題を引けます。"
      : created.team
        ? "チーム作品を登録しました。チーム名と表示名は LOG の作品詳細で確認できます。"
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

  // A challenge completed with an existing work is not a new work announcement.
  if (completedExistingPost) return;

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
}): Promise<void> => {
  const { interaction, postId, userId, backendClient, discordRest, startedAtMs } = params;
  try {
    const post = await backendClient.getOwnedPost(postId, { authorDiscordId: userId });
    await safeEditOriginalPayload(
      discordRest,
      interaction.application_id,
      interaction.token,
      buildPostActionPanelPayload(post),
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
      if (!discordId) return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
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
        {
          displayName: resolveDiscordDisplayName(interaction) ?? "メンバー",
          avatar: interaction.member?.avatar ?? interaction.member?.user?.avatar ?? null,
          ...(interaction.member?.avatar && interaction.guild_id
            ? { guildId: interaction.guild_id }
            : {}),
        },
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

    const lookupRegisterChallenge = (userId: string, binding: ServiceBindingFetcher) => {
      // Leave time to serialize the response within Discord's 3-second limit.
      const remaining = 2400 - (Date.now() - requestStartedAtMs);
      if (remaining <= 0) throw new Error("Modal deadline");
      return activeChallenge(
        binding,
        config.internalApiSecret,
        userId,
        Math.min(remaining, modalPrefillTimeoutMs),
      );
    };
    const registerChallengeUnavailable =
      "挑戦状況を確認できませんでした。時間をおいて /register を実行し直してください。";
    const registerChallengeStale = "この登録ボタンは使えません。/register を実行し直してください。";

    const registerTeamUnavailable =
      "チーム登録の確認情報を検証できません。/register を実行し直してください。";
    const registrationTeamContext = () => {
      if (!("application_id" in interaction)) return null;
      const owner = interaction.member?.user?.id;
      if (
        !owner ||
        !/^[1-9][0-9]{0,19}$/.test(owner) ||
        !interaction.guild_id ||
        !interaction.channel_id ||
        interaction.application_id !== config.clientId
      )
        return null;
      return {
        owner,
        application: interaction.application_id,
        guild: interaction.guild_id,
        channel: interaction.channel_id,
      };
    };

    const drafts = c.env.REGISTER_DRAFTS;
    const expiredDraft = () =>
      c.json(
        buildEphemeralMessageResponse(
          "下書きは更新済み、または期限切れです。最新の画面を使うか /register を実行し直してください。",
        ),
        200,
      );
    if (
      (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT ||
        interaction.type === INTERACTION_TYPE.MODAL_SUBMIT) &&
      "data" in interaction &&
      "custom_id" in interaction.data &&
      interaction.data.custom_id.startsWith("reg-draft:")
    ) {
      const ref = parseDraftId(interaction.data.custom_id);
      const owner = registrationTeamContext();
      if (!ref || !owner || !drafts) return expiredDraft();
      const { id, revision, action } = ref;
      try {
        if (interaction.type === INTERACTION_TYPE.MODAL_SUBMIT) {
          if (action !== "name" || !("components" in interaction.data)) return expiredDraft();
          const component = interaction.data.components
            .flatMap((x) =>
              "component" in x ? [x.component] : "components" in x ? x.components : [],
            )
            .find(
              (x) => x?.custom_id === memberField && x.type === DISCORD_COMPONENT_TYPE.TEXT_INPUT,
            );
          const name = component && "value" in component ? (component.value ?? "") : "";
          if (!validTeamText(name))
            return c.json(
              buildEphemeralMessageResponse(
                "メンションではなく、掲載できる表示名を50文字以内で入力してください。",
              ),
              200,
            );
          const updated = await draftAction(drafts, id, { op: "add", owner, revision, name });
          if (updated.status === 422)
            return c.json(
              buildEphemeralMessageResponse(
                "同じ表示名は追加済みか、メンバーが上限の10人に達しています。",
              ),
              200,
            );
          if (!updated.view) return expiredDraft();
          const panel = draftPanel(id, updated.view);
          return "message" in interaction && interaction.message
            ? c.json(buildUpdateMessageResponse(panel), 200)
            : c.json(
                {
                  type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                  data: { ...panel, flags: EPHEMERAL_FLAG },
                },
                200,
              );
        }
        if (
          !("component_type" in interaction.data) ||
          interaction.data.component_type !== DISCORD_COMPONENT_TYPE.BUTTON ||
          action === "name"
        )
          return expiredDraft();
        if (action === "finish" && !c.env.BACKEND)
          return c.json(buildEphemeralMessageResponse(UNKNOWN_REGISTRATION_MESSAGE), 200);
        const result = await draftAction(drafts, id, {
          op: action === "add" ? "open" : action,
          owner,
          revision,
        });
        if (action === "cancel" && result.status === 204)
          return c.json(
            buildUpdateMessageResponse({ content: "チーム作品の登録を取り消しました。" }),
            200,
          );
        if (!result.view) return expiredDraft();
        if (action === "add") {
          if ((result.view.input.team?.members.length ?? 0) >= 10) return expiredDraft();
          return c.json(
            { type: INTERACTION_RESPONSE_TYPE.MODAL, data: memberModal(id, revision) },
            200,
          );
        }
        if (action === "remove")
          return c.json(buildUpdateMessageResponse(draftPanel(id, result.view)), 200);
        if (action !== "finish" || !c.env.BACKEND) return expiredDraft();
        const backendClient = resolveBackendClient(c.env.BACKEND, config.internalApiSecret, id);
        safeWaitUntil(
          c,
          processModalSubmissionAsync({
            interaction,
            input: result.view.input,
            backendClient,
            discordRest,
            startedAtMs: requestStartedAtMs,
          }),
        );
        return c.json(
          {
            type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
            data: { flags: EPHEMERAL_FLAG },
          },
          200,
        );
      } catch {
        return c.json(
          buildEphemeralMessageResponse(
            "チームの下書きを確認できませんでした。時間をおいてお試しください。",
          ),
          200,
        );
      }
    }

    // 5. スラッシュコマンド (type: 2)
    if (
      interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND &&
      "data" in interaction &&
      "name" in interaction.data &&
      interaction.data.type === APPLICATION_COMMAND_TYPE.CHAT_INPUT
    ) {
      if (interaction.data.name === REGISTER_COMMAND_NAME) {
        const userId = interaction.member?.user?.id;
        const binding = c.env.BACKEND;
        if (
          !userId ||
          !/^[1-9][0-9]{0,19}$/.test(userId) ||
          interaction.application_id !== config.clientId
        )
          return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
        if (!binding)
          return c.json(buildEphemeralMessageResponse(registerChallengeUnavailable), 200);

        const teamOption = parseTeamOptions(interaction.data.options);
        if (!teamOption.ok)
          return c.json(
            buildEphemeralMessageResponse(
              "チーム名は50文字以内、メンバーはカンマ区切りで10人まで（各50文字以内）です。メンバーを入力する場合はチーム名も指定し、メンションではなく掲載できる表示名を入力してください。",
            ),
            200,
          );

        // Keep old installed slash definitions working until command rollout is complete.
        const legacyComplete = interaction.data.options?.some(
          (o) => o.name === "challenge" && o.value === true,
        );
        const ordinaryChoices = (
          active: Awaited<ReturnType<typeof lookupRegisterChallenge>>,
          unavailable = false,
        ) => {
          const choice = buildRegisterStatusChoices(active, userId, nowMs());
          return c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                ...choice,
                content: unavailable
                  ? "挑戦状況を確認できなかったため、お題なしで登録できます。お題に紐付ける場合は時間をおいて /register を実行し直してください。\n" +
                    choice.content
                  : choice.content,
                flags: EPHEMERAL_FLAG,
                allowed_mentions: { parse: [] },
              },
            },
            200,
          );
        };
        try {
          const challenge = await lookupRegisterChallenge(userId, binding);
          if (legacyComplete && !challenge)
            return c.json(
              buildEphemeralMessageResponse(
                "挑戦中のお題がありません。/challenge で確認してください。",
              ),
              200,
            );
          if (teamOption.team) {
            const ctx = registrationTeamContext();
            if (!ctx) return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
            return c.json(
              {
                type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                data: await buildTeamPreview(
                  ctx,
                  teamOption.team,
                  challenge,
                  nowMs(),
                  config.internalApiSecret,
                ),
              },
              200,
            );
          }
          if (legacyComplete)
            return c.json(
              {
                type: INTERACTION_RESPONSE_TYPE.MODAL,
                data: buildRegisterModalData(challenge?.id),
              },
              200,
            );
          return ordinaryChoices(challenge);
        } catch {
          if (!legacyComplete && !teamOption.team) return ordinaryChoices(null, true);
          return c.json(buildEphemeralMessageResponse(registerChallengeUnavailable), 200);
        }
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
      if (interaction.data.custom_id.startsWith(REGISTER_STATUS_PREFIX)) {
        const choice = parseInlineRegisterChoice(
          interaction.data.custom_id,
          REGISTER_STATUS_PREFIX,
          nowMs(),
        );
        const ctx = registrationTeamContext();
        if (
          !choice ||
          !ctx ||
          ctx.owner !== choice.owner ||
          interaction.data.component_type !== DISCORD_COMPONENT_TYPE.BUTTON
        )
          return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);
        const binding = c.env.BACKEND;
        if (!binding)
          return c.json(buildEphemeralMessageResponse(registerChallengeUnavailable), 200);
        try {
          // Only a choice that completes a challenge is tied to its current state.
          if (choice.mode === "c") {
            const active = await lookupRegisterChallenge(choice.owner, binding);
            if (active?.id !== choice.activeId)
              return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);
          }
          return c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.MODAL,
              data: buildSingleRegisterModal(interaction.data.custom_id, choice.mode),
            },
            200,
          );
        } catch {
          return c.json(buildEphemeralMessageResponse(registerChallengeUnavailable), 200);
        }
      }

      if (interaction.data.custom_id.startsWith(TEAM_BUTTON_PREFIX)) {
        const choice = parseTeamChoice(interaction.data.custom_id, TEAM_BUTTON_PREFIX, nowMs());
        const ctx = registrationTeamContext();
        if (!choice || !ctx || interaction.data.component_type !== DISCORD_COMPONENT_TYPE.BUTTON)
          return c.json(buildEphemeralMessageResponse(registerTeamUnavailable), 200);
        try {
          const proof = await verifyTeamPreview(
            interaction.message,
            ctx,
            choice,
            config.internalApiSecret,
          );
          if (!proof || !c.env.BACKEND)
            return c.json(buildEphemeralMessageResponse(registerTeamUnavailable), 200);
          const active = await lookupRegisterChallenge(ctx.owner, c.env.BACKEND);
          if ((active?.id ?? "-") !== choice.challenge)
            return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);
          return c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.MODAL,
              data: {
                ...buildRegisterModalData(choice.mode === "y" ? choice.challenge : undefined),
                custom_id: teamModalId(choice, proof.messageId),
              },
            },
            200,
          );
        } catch {
          return c.json(buildEphemeralMessageResponse(registerTeamUnavailable), 200);
        }
      }

      if (interaction.data.custom_id.startsWith(REGISTER_CHOICE_PREFIX)) {
        const choice = parseRegisterChoice(interaction.data.custom_id, nowMs());
        if (!choice || interaction.data.component_type !== DISCORD_COMPONENT_TYPE.BUTTON)
          return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);
        if (
          interaction.member?.user?.id !== choice.owner ||
          interaction.application_id !== config.clientId
        )
          return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
        const binding = c.env.BACKEND;
        if (!binding)
          return c.json(buildEphemeralMessageResponse(registerChallengeUnavailable), 200);
        try {
          const current = await lookupRegisterChallenge(choice.owner, binding);
          if (!current || current.id !== choice.challengeId)
            return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);
          // The write transaction revalidates the exact active UUID even if the challenge
          // changes after this modal opens. Choosing “continue” sends no UUID at all.
          return c.json(
            {
              type: INTERACTION_RESPONSE_TYPE.MODAL,
              data: buildRegisterModalData(
                choice.mode === "complete" ? choice.challengeId : undefined,
              ),
            },
            200,
          );
        } catch {
          return c.json(buildEphemeralMessageResponse(registerChallengeUnavailable), 200);
        }
      }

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

      // Old Discord messages can still contain /edit buttons from before deletion was removed.
      if (interaction.data.custom_id.startsWith("edit-post-delete-")) {
        return c.json(buildEphemeralMessageResponse(REMOVED_EDIT_ACTION_MESSAGE), 200);
      }

      const action = parseEditComponentCustomId(interaction.data.custom_id);
      if (!action) {
        if (interaction.data.custom_id.startsWith("edit-post-")) {
          return c.json(buildEphemeralMessageResponse(INVALID_POST_ID_MESSAGE), 200);
        }
        return c.json(buildEphemeralMessageResponse("未対応のインタラクションです。"), 200);
      }

      const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
      if (!userId) {
        return c.json(buildEphemeralMessageResponse(PERMISSION_DENIED_MESSAGE), 200);
      }

      const backendBinding = c.env.BACKEND;
      if (!backendBinding) {
        console.error("BACKEND Service Binding is not configured");
        const fallbackMessage =
          action.kind === "toggle_status" ? UNKNOWN_UPDATE_MESSAGE : UNKNOWN_FETCH_POSTS_MESSAGE;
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
    }

    // 7. モーダル送信 (type: 5)
    if (
      interaction.type === INTERACTION_TYPE.MODAL_SUBMIT &&
      "data" in interaction &&
      "custom_id" in interaction.data
    ) {
      const [modalId, legacyChallengeId, ...extra] = interaction.data.custom_id.split(":");
      const isTeamModal = interaction.data.custom_id.startsWith(TEAM_MODAL_PREFIX);
      const isInlineModal = interaction.data.custom_id.startsWith(REGISTER_INLINE_PREFIX);
      const isSingleModal = interaction.data.custom_id.startsWith(REGISTER_SINGLE_MODAL_PREFIX);
      if (modalId === REGISTER_MODAL_CUSTOM_ID || isTeamModal || isInlineModal || isSingleModal) {
        if (
          !isTeamModal &&
          !isInlineModal &&
          !isSingleModal &&
          (extra.length ||
            (legacyChallengeId !== undefined && !postIdSchema.safeParse(legacyChallengeId).success))
        )
          return c.json(
            buildEphemeralMessageResponse("無効な登録画面です。/register を実行し直してください。"),
            200,
          );
        const userId = interaction.member?.user?.id ?? interaction.user?.id ?? "";
        let team: PostTeam | undefined;
        let challengeId: string | undefined = legacyChallengeId;
        if (isTeamModal) {
          const ctx = registrationTeamContext();
          const choice = parseTeamChoice(interaction.data.custom_id, TEAM_MODAL_PREFIX, nowMs());
          if (!ctx || !choice)
            return c.json(buildEphemeralMessageResponse(registerTeamUnavailable), 200);
          try {
            const proof = await verifyTeamPreview(
              interaction.message,
              ctx,
              choice,
              config.internalApiSecret,
            );
            if (!proof) return c.json(buildEphemeralMessageResponse(registerTeamUnavailable), 200);
            team = proof.team;
            challengeId = choice.mode === "y" ? choice.challenge : undefined;
          } catch {
            return c.json(buildEphemeralMessageResponse(registerTeamUnavailable), 200);
          }
        }
        const rawFields = extractRegisterModalFields(interaction.data.components, userId);
        if (isSingleModal) {
          const claim = parseInlineRegisterChoice(
            interaction.data.custom_id,
            REGISTER_SINGLE_MODAL_PREFIX,
            nowMs(),
          );
          const ctx = registrationTeamContext();
          if (!claim || !ctx || ctx.owner !== claim.owner)
            return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);

          const parsedTeam = parseSeparateRegisterTeam(
            rawFields.team ?? "",
            rawFields.members ?? "",
          );
          if (!parsedTeam.ok)
            return c.json(
              buildEphemeralMessageResponse(
                "メンバーを入れる場合はチーム名も入力してください。各50文字以内・1行1人で最大10人まで、メンションではなく掲載できる表示名を使ってください。",
              ),
              200,
            );

          team = parsedTeam.team;
          challengeId = claim.mode === "c" ? claim.activeId : undefined;
          rawFields.status = claim.mode === "w" ? "wip" : "published";
          rawFields.tags = "";
        }
        if (isInlineModal) {
          const choice = parseInlineRegisterChoice(
            interaction.data.custom_id,
            REGISTER_INLINE_PREFIX,
            nowMs(),
          );
          const ctx = registrationTeamContext();
          if (!choice || !ctx || ctx.owner !== choice.owner)
            return c.json(buildEphemeralMessageResponse(registerChallengeStale), 200);
          const name = rawFields.team ?? "";
          const parsedTeam = drafts
            ? !name.trim()
              ? ({ ok: true, team: undefined } as const)
              : validTeamText(name)
                ? ({ ok: true, team: { name: name.trim(), members: [] as string[] } } as const)
                : ({ ok: false } as const)
            : parseInlineRegisterTeam(name);
          if (!parsedTeam.ok)
            return c.json(
              buildEphemeralMessageResponse(
                drafts
                  ? "チーム名はメンションを使わず、50文字以内で入力してください。"
                  : "チーム情報を確認してください。1行目はチーム名、2行目以降は掲載許可を得た表示名を1行1人で、最大10人・各50文字以内です。メンションは使わず、個人投稿の場合は空欄にしてください。",
              ),
              200,
            );
          team = parsedTeam.team;
          challengeId = choice.mode === "c" ? choice.activeId : undefined;
          rawFields.status = choice.mode === "w" ? "wip" : "published";
        }
        const parsedInput = parseRegisterModalInput(rawFields, { challengeId, team });

        // 入力バリデーション不正時は DB を呼ばず即時エフェメラル応答
        if (!parsedInput.success) {
          return c.json(buildEphemeralMessageResponse(parsedInput.errorMessage), 200);
        }

        if (isInlineModal && drafts && parsedInput.data.team) {
          const owner = registrationTeamContext();
          if (!owner || !/^[1-9][0-9]{0,19}$/.test(interaction.id)) return expiredDraft();
          try {
            const result = await draftAction(drafts, interaction.id, {
              op: "create",
              owner,
              input: parsedInput.data,
            });
            if (!result.view) return expiredDraft();
            return c.json(
              {
                type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                data: { ...draftPanel(interaction.id, result.view), flags: EPHEMERAL_FLAG },
              },
              200,
            );
          } catch {
            return c.json(
              buildEphemeralMessageResponse(
                "チームの下書きを作れませんでした。時間をおいて /register を実行し直してください。",
              ),
              200,
            );
          }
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

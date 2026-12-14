import type { OwnedPostResponse, PostResponse } from "@logeek/shared";
import type { ExecutionContext as HonoExecutionContext } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildEditDeleteAskCustomId,
  buildEditDeleteConfirmCustomId,
  buildEditModalCustomId,
  buildEditOpenModalCustomId,
  buildEditStatusCustomId,
  computeEditModalBaseline,
  EDIT_COMMAND_NAME,
  EDIT_DELETE_CANCEL_CUSTOM_ID,
  EDIT_SELECT_POST_CUSTOM_ID,
} from "../commands/edit";
import {
  POST_FORBIDDEN_MESSAGE,
  POST_NOT_FOUND_MESSAGE,
  UNKNOWN_DELETE_MESSAGE,
  UNKNOWN_UPDATE_MESSAGE,
} from "../services/backend-client";
import { createDiscordInteractionRestClient } from "./discord-rest";
import {
  APPLICATION_COMMAND_TYPE,
  DISCORD_COMPONENT_TYPE,
  EPHEMERAL_FLAG,
  INTERACTION_RESPONSE_TYPE,
  INTERACTION_TYPE,
} from "./discord-types";
import {
  createBotApp,
  EDIT_DELETE_CANCELLED_MESSAGE,
  INVALID_POST_ID_MESSAGE,
  PERMISSION_DENIED_MESSAGE,
  type BotWorkerBindings,
  type ServiceBindingFetcher,
} from "./interaction-handler";
import { REGISTER_FIELD_IDS } from "./register-modal";

const encoder = new TextEncoder();
const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

let keyPair: { publicKeyHex: string; privateKey: CryptoKey };
const FIXED_NOW_MS = 1_796_800_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);
const TEST_CLIENT_ID = "111111111111111111";
const TEST_GUILD_ID = "222222222222222222";
const TEST_CHANNEL_ID = "333333333333333333";
const TEST_ROLE_ID = "444444444444444444";
const TEST_USER_ID = "555555555555555555";
const TEST_INTERNAL_SECRET = "super-secret-internal-token-edit-15";
const TEST_INTERACTION_TOKEN = "super-secret-discord-token-edit-15";
const POST_ID = "550e8400-e29b-41d4-a716-446655440011";
const OTHER_POST_ID = "550e8400-e29b-41d4-a716-446655440099";

const samplePost: PostResponse = {
  id: POST_ID,
  title: "もくもく会 WIP アプリ",
  url: "https://example.com/wip",
  comment: "あとでデプロイします",
  status: "wip",
  tags: ["Hono", "TypeScript"],
  ogpImageUrl: null,
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
};

const sampleOwnedPost: OwnedPostResponse = {
  ...samplePost,
  manualTags: ["TypeScript"],
};

beforeAll(async () => {
  const generated = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in generated) || !("privateKey" in generated)) {
    throw new Error("Expected Ed25519 CryptoKeyPair");
  }
  const exported = await crypto.subtle.exportKey("raw", generated.publicKey);
  keyPair = {
    publicKeyHex: bytesToHex(new Uint8Array(exported as ArrayBuffer)),
    privateKey: generated.privateKey,
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const signRawBody = async (rawBody: string) => {
  const timestamp = String(FIXED_NOW_SEC);
  const tsBytes = encoder.encode(timestamp);
  const bodyBytes = encoder.encode(rawBody);
  const payload = new Uint8Array(tsBytes.byteLength + bodyBytes.byteLength);
  payload.set(tsBytes, 0);
  payload.set(bodyBytes, tsBytes.byteLength);
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", keyPair.privateKey, payload));
  return { signature: bytesToHex(sig), timestamp };
};

const createExecutionCtxCapture = () => {
  const pending: Promise<unknown>[] = [];
  const executionCtx: HonoExecutionContext = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
    props: {},
  };
  return { executionCtx, flush: async () => Promise.all(pending) };
};

const makeEnv = (backendFetch: ServiceBindingFetcher["fetch"]): BotWorkerBindings => ({
  DISCORD_PUBLIC_KEY: keyPair.publicKeyHex,
  DISCORD_CLIENT_ID: TEST_CLIENT_ID,
  DISCORD_GUILD_ID: TEST_GUILD_ID,
  DISCORD_ALLOWED_CHANNEL_ID: TEST_CHANNEL_ID,
  DISCORD_ALLOWED_ROLE_ID: TEST_ROLE_ID,
  INTERNAL_API_SECRET: TEST_INTERNAL_SECRET,
  BACKEND: { fetch: backendFetch },
});

const sendSignedInteraction = async (
  app: ReturnType<typeof createBotApp>,
  env: BotWorkerBindings,
  payload: Record<string, unknown>,
) => {
  const rawBody = JSON.stringify(payload);
  const { signature, timestamp } = await signRawBody(rawBody);
  const { executionCtx, flush } = createExecutionCtxCapture();
  const res = await app.fetch(
    new Request("https://bot.example/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Signature-Ed25519": signature,
        "X-Signature-Timestamp": timestamp,
      },
      body: rawBody,
    }),
    env,
    executionCtx,
  );
  await flush();
  return res;
};

describe("/edit HTTP Interaction フロー (#15)", () => {
  it("/edit コマンドで即時エフェメラル defer し、本人の作品一覧セレクトメニューを返す", async () => {
    const backendFetch = vi.fn<ServiceBindingFetcher["fetch"]>().mockResolvedValue(
      new Response(JSON.stringify({ posts: [samplePost], hasMore: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const discordFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    const res = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-cmd-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: { type: APPLICATION_COMMAND_TYPE.CHAT_INPUT, name: EDIT_COMMAND_NAME },
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: EPHEMERAL_FLAG },
    });

    expect(backendFetch).toHaveBeenCalledTimes(1);
    const [backendUrl, backendInit] = backendFetch.mock.calls[0]!;
    expect(String(backendUrl)).toBe("https://backend.internal/api/internal/posts/mine");
    expect(backendInit?.method).toBe("POST");
    expect(JSON.parse(String(backendInit?.body))).toEqual({ authorDiscordId: TEST_USER_ID });

    expect(discordFetch).toHaveBeenCalledTimes(1);
    const discordBody = JSON.parse(String(discordFetch.mock.calls[0]?.[1]?.body));
    expect(discordBody.allowed_mentions).toEqual({ parse: [] });
    expect(discordBody.components[0].components[0].custom_id).toBe(EDIT_SELECT_POST_CUSTOM_ID);
    expect(discordBody.components[0].components[0].options[0].value).toBe(POST_ID);
  });

  it("権限外チャンネルや DM での /edit コマンド・コンポーネント操作を拒否する", async () => {
    const backendFetch = vi.fn<ServiceBindingFetcher["fetch"]>();
    const app = createBotApp({ nowMs: () => FIXED_NOW_MS });

    const wrongChannelRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-deny-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      guild_id: TEST_GUILD_ID,
      channel_id: "999999999999999999",
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: { type: APPLICATION_COMMAND_TYPE.CHAT_INPUT, name: EDIT_COMMAND_NAME },
    });
    expect(await wrongChannelRes.json()).toMatchObject({
      type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: PERMISSION_DENIED_MESSAGE, flags: EPHEMERAL_FLAG },
    });

    const dmComponentRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-deny-2",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: null,
      channel_id: null,
      user: { id: TEST_USER_ID },
      data: {
        custom_id: buildEditDeleteConfirmCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(await dmComponentRes.json()).toMatchObject({
      type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: PERMISSION_DENIED_MESSAGE, flags: EPHEMERAL_FLAG },
    });
    expect(backendFetch).not.toHaveBeenCalled();
  });

  it("選択値改変（不正 UUID / 他人の作品）を拒否する", async () => {
    const backendFetch = vi.fn<ServiceBindingFetcher["fetch"]>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: "FORBIDDEN", message: "この作品を操作する権限がありません" },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );
    const discordFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    // 不正 UUID はバックエンドを呼ばずに即時拒否
    const invalidSelectRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-tamper-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: EDIT_SELECT_POST_CUSTOM_ID,
        component_type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
        values: ["../tampered-id"],
      },
    });
    expect(await invalidSelectRes.json()).toMatchObject({
      type: INTERACTION_RESPONSE_TYPE.UPDATE_MESSAGE,
      data: { content: INVALID_POST_ID_MESSAGE, components: [] },
    });
    expect(backendFetch).not.toHaveBeenCalled();

    // 他人の UUID へ改変された場合はサーバー側 403 で拒否
    const otherUserSelectRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-tamper-2",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: EDIT_SELECT_POST_CUSTOM_ID,
        component_type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
        values: [OTHER_POST_ID],
      },
    });
    expect(await otherUserSelectRes.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE,
    });
    const discordBody = JSON.parse(String(discordFetch.mock.calls[0]?.[1]?.body));
    expect(discordBody.content).toBe(POST_FORBIDDEN_MESSAGE);
    expect(discordBody.components).toEqual([]);
  });

  it("編集モーダル表示（プリフィル成功・他人の作品拒否・タイムアウト時部分更新フォールバック）と PATCH 更新が動作する", async () => {
    const updatedPost: PostResponse = {
      ...samplePost,
      title: "@everyone 完成版アプリ",
      url: "https://example.com/deployed",
      comment: "公開しました",
      status: "published",
      tags: ["TypeScript", "Cloudflare"],
    };

    const backendFetch = vi
      .fn<ServiceBindingFetcher["fetch"]>()
      // 1. 編集ボタン押下 → 所有確認＆現在値取得（手動タグ・自動タグ分離済み）
      .mockResolvedValueOnce(
        new Response(JSON.stringify(sampleOwnedPost), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      // 2. 他人の作品の編集ボタン → 403 拒否
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "FORBIDDEN", message: "この作品を操作する権限がありません" },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        ),
      )
      // 3. 通信エラー時の部分更新モーダルフォールバック
      .mockRejectedValueOnce(new TypeError("network timeout"))
      // 4. モーダル送信（コメントのみ変更） → PATCH /api/posts/:id
      .mockResolvedValueOnce(
        new Response(JSON.stringify(updatedPost), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const discordFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    // 1. プリフィル済みモーダル起動（手動タグのみプリフィルされ、自動タグ Hono は入らない）
    const openModalRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-modal-open-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditOpenModalCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    const openModalBody = await openModalRes.json();
    expect(openModalBody.type).toBe(INTERACTION_RESPONSE_TYPE.MODAL);
    expect(openModalBody.data.custom_id).toBe(
      buildEditModalCustomId("full", POST_ID, computeEditModalBaseline(sampleOwnedPost)),
    );
    expect(openModalBody.data.components[0].component.value).toBe(sampleOwnedPost.title);
    expect(openModalBody.data.components[4].component.value).toBe("TypeScript");

    // 2. 他人の作品はモーダルを開かず即拒否
    const forbiddenModalRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-modal-open-2",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditOpenModalCustomId(OTHER_POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(await forbiddenModalRes.json()).toMatchObject({
      type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: POST_FORBIDDEN_MESSAGE, flags: EPHEMERAL_FLAG },
    });

    // 3. 取得遅延・失敗時は partial モードでモーダルを開く
    const fallbackModalRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-modal-open-3",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditOpenModalCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    const fallbackModalBody = await fallbackModalRes.json();
    expect(fallbackModalBody.type).toBe(INTERACTION_RESPONSE_TYPE.MODAL);
    expect(fallbackModalBody.data.custom_id).toBe(buildEditModalCustomId("partial", POST_ID));

    // 4. モーダル送信（コメントのみ変更）→ PATCH には変更項目のみ送信し、未変更タグ・自動タグを上書きしない
    const submitRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-modal-submit-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MODAL_SUBMIT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: openModalBody.data.custom_id,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.title,
              value: sampleOwnedPost.title,
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.url,
              value: sampleOwnedPost.url,
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.comment,
              value: "公開しました",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
              custom_id: REGISTER_FIELD_IDS.status,
              values: [],
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.tags,
              value: "TypeScript",
            },
          },
        ],
      },
    });

    expect(await submitRes.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: EPHEMERAL_FLAG },
    });

    const [patchUrl, patchInit] = backendFetch.mock.calls[3]!;
    expect(String(patchUrl)).toBe(`https://backend.internal/api/posts/${POST_ID}`);
    expect(patchInit?.method).toBe("PATCH");
    expect(JSON.parse(String(patchInit?.body))).toEqual({
      comment: "公開しました",
      authorDiscordId: TEST_USER_ID,
    });

    const discordBody = JSON.parse(String(discordFetch.mock.calls[0]?.[1]?.body));
    expect(discordBody.content).toContain("作品を更新しました。");
    expect(discordBody.content).toContain("公開済み");
    expect(discordBody.allowed_mentions).toEqual({ parse: [] });
  });

  it("partial モードのモーダル送信では未入力項目を PATCH ボディへ含めず既存値を上書きしない", async () => {
    const backendFetch = vi.fn<ServiceBindingFetcher["fetch"]>().mockResolvedValueOnce(
      new Response(JSON.stringify({ ...samplePost, url: "https://example.com/partial-url" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const discordFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    const res = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-modal-partial-submit-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MODAL_SUBMIT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditModalCustomId("partial", POST_ID),
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.title,
              value: "",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.url,
              value: "https://example.com/partial-url",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.comment,
              value: "   ",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
              custom_id: REGISTER_FIELD_IDS.status,
              values: [],
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: REGISTER_FIELD_IDS.tags,
              value: "",
            },
          },
        ],
      },
    });

    expect(await res.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: EPHEMERAL_FLAG },
    });

    const [patchUrl, patchInit] = backendFetch.mock.calls[0]!;
    expect(String(patchUrl)).toBe(`https://backend.internal/api/posts/${POST_ID}`);
    expect(patchInit?.method).toBe("PATCH");
    expect(JSON.parse(String(patchInit?.body))).toEqual({
      url: "https://example.com/partial-url",
      authorDiscordId: TEST_USER_ID,
    });
  });

  it("ワンクリック WIP → 公開済み切替・削除確認・キャンセル・削除確定・通信失敗時の結果不明案内が動作する", async () => {
    const publishedPost: PostResponse = { ...samplePost, status: "published" };
    const publishedOwnedPost: OwnedPostResponse = { ...sampleOwnedPost, status: "published" };
    const backendFetch = vi
      .fn<ServiceBindingFetcher["fetch"]>()
      // 1. ステータス切替 PATCH
      .mockResolvedValueOnce(
        new Response(JSON.stringify(publishedPost), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      // 2. 削除ボタン → 所有確認して確認 UI を表示
      .mockResolvedValueOnce(
        new Response(JSON.stringify(publishedOwnedPost), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      // 3. 削除確定 → DELETE 204
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      // 4. 削除確定で 503 → 結果不明メッセージ
      .mockResolvedValueOnce(new Response("service unavailable", { status: 503 }))
      // 5. ステータス切替でネットワーク障害 → 結果不明メッセージ
      .mockRejectedValueOnce(new TypeError("connection reset"))
      // 6. 削除確定で 404 → 見つかりません
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const discordFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    // 1. WIP -> published 切替
    const toggleRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-toggle-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditStatusCustomId("published", POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(await toggleRes.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE,
    });
    expect(backendFetch.mock.calls[0]?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(discordFetch.mock.calls[0]?.[1]?.body)).content).toContain(
      "公開ステータスを更新しました。",
    );

    // 2. 削除ボタン → 確認画面表示（まだ DELETE は呼ばない）
    const askDeleteRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-del-ask-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditDeleteAskCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(await askDeleteRes.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE,
    });
    expect(JSON.parse(String(discordFetch.mock.calls[1]?.[1]?.body)).content).toContain(
      "本当に削除しますか",
    );

    // キャンセルボタン → 即時 UPDATE_MESSAGE（DELETE は呼ばない）
    const cancelRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-del-cancel-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: EDIT_DELETE_CANCEL_CUSTOM_ID,
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(await cancelRes.json()).toMatchObject({
      type: INTERACTION_RESPONSE_TYPE.UPDATE_MESSAGE,
      data: { content: EDIT_DELETE_CANCELLED_MESSAGE, components: [] },
    });

    // 3. 削除確定 → DELETE /api/posts/:id 呼び出し
    const confirmDeleteRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-del-confirm-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditDeleteConfirmCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(await confirmDeleteRes.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_UPDATE_MESSAGE,
    });
    expect(backendFetch.mock.calls[2]?.[1]?.method).toBe("DELETE");
    expect(JSON.parse(String(backendFetch.mock.calls[2]?.[1]?.body))).toEqual({
      authorDiscordId: TEST_USER_ID,
    });
    expect(JSON.parse(String(discordFetch.mock.calls[2]?.[1]?.body)).content).toBe(
      "作品を削除しました。",
    );

    // 4. 削除確定で 503 → 結果不明案内
    await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-del-confirm-503",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditDeleteConfirmCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(JSON.parse(String(discordFetch.mock.calls[3]?.[1]?.body)).content).toBe(
      UNKNOWN_DELETE_MESSAGE,
    );

    // 5. 更新でネットワーク障害 → 結果不明案内
    await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-toggle-neterr",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditStatusCustomId("wip", POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(JSON.parse(String(discordFetch.mock.calls[4]?.[1]?.body)).content).toBe(
      UNKNOWN_UPDATE_MESSAGE,
    );

    // 6. 削除確定で 404 → 見つかりません
    await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "edit-del-confirm-404",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: buildEditDeleteConfirmCustomId(POST_ID),
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    expect(JSON.parse(String(discordFetch.mock.calls[5]?.[1]?.body)).content).toBe(
      POST_NOT_FOUND_MESSAGE,
    );
  });
});

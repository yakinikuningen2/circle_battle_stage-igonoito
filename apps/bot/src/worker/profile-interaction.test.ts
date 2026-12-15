import type { AuthorProfileResponse } from "@logeek/shared";
import type { ExecutionContext as HonoExecutionContext } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  PROFILE_COMMAND_NAME,
  PROFILE_FIELD_IDS,
  PROFILE_MODAL_CUSTOM_ID,
  PROFILE_OPEN_MODAL_CUSTOM_ID,
} from "../commands/profile";
import { UNKNOWN_PROFILE_SAVE_MESSAGE } from "../services/backend-client";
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
  PERMISSION_DENIED_MESSAGE,
  type BotWorkerBindings,
  type ServiceBindingFetcher,
} from "./interaction-handler";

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
const TEST_INTERNAL_SECRET = "super-secret-internal-token-profile-71";
const TEST_INTERACTION_TOKEN = "super-secret-discord-token-profile-71";

const existingProfile: AuthorProfileResponse = {
  id: "550e8400-e29b-41d4-a716-446655440071",
  displayName: "DB保存済み表示名",
  githubUsername: "octocat",
  githubUrl: "https://github.com/octocat",
  xUsername: null,
  xUrl: null,
  postCount: 2,
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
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

describe("/profile HTTP Interaction フロー (#71)", () => {
  it("初回の /profile は追加の Discord REST 通信なしで nick → global_name → username を初期値に設定したモーダルを開く", async () => {
    const backendFetch = vi.fn<ServiceBindingFetcher["fetch"]>().mockResolvedValue(
      new Response(JSON.stringify({ registered: false, profile: null, postCount: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const discordFetch = vi.fn<typeof fetch>();
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    const res = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-cmd-initial",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: {
        nick: "もくもくニックネーム",
        user: { id: TEST_USER_ID, global_name: "グローバル名", username: "raw_user" },
        roles: [TEST_ROLE_ID],
      },
      data: { type: APPLICATION_COMMAND_TYPE.CHAT_INPUT, name: PROFILE_COMMAND_NAME },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe(INTERACTION_RESPONSE_TYPE.MODAL);
    expect(body.data.custom_id).toBe(PROFILE_MODAL_CUSTOM_ID);
    expect(body.data.components[0].component.value).toBe("もくもくニックネーム");
    expect(discordFetch).not.toHaveBeenCalled();
  });

  it("登録済みユーザーの /profile は現在内容パネルを非公開表示し、編集ボタン押下時は DB の表示名を優先してモーダルを開く", async () => {
    const backendFetch = vi
      .fn<ServiceBindingFetcher["fetch"]>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ registered: true, profile: existingProfile }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ registered: true, profile: existingProfile }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const app = createBotApp({ nowMs: () => FIXED_NOW_MS });

    const panelRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-cmd-registered",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: {
        nick: "Discord側の別名",
        user: { id: TEST_USER_ID, global_name: "グローバル名", username: "raw_user" },
        roles: [TEST_ROLE_ID],
      },
      data: { type: APPLICATION_COMMAND_TYPE.CHAT_INPUT, name: PROFILE_COMMAND_NAME },
    });
    const panelBody = await panelRes.json();
    expect(panelBody.type).toBe(INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
    expect(panelBody.data.flags).toBe(EPHEMERAL_FLAG);
    expect(panelBody.data.allowed_mentions).toEqual({ parse: [] });
    expect(panelBody.data.content).toContain("DB保存済み表示名");
    expect(panelBody.data.content).toContain("https://github.com/octocat");
    expect(panelBody.data.content).toContain("紐づいている作品数: 2件");
    expect(panelBody.data.components[0].components[0].custom_id).toBe(PROFILE_OPEN_MODAL_CUSTOM_ID);

    const openModalRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-btn-open",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: {
        nick: "Discord側の別名",
        user: { id: TEST_USER_ID, global_name: "グローバル名", username: "raw_user" },
        roles: [TEST_ROLE_ID],
      },
      data: {
        custom_id: PROFILE_OPEN_MODAL_CUSTOM_ID,
        component_type: DISCORD_COMPONENT_TYPE.BUTTON,
      },
    });
    const modalBody = await openModalRes.json();
    expect(modalBody.type).toBe(INTERACTION_RESPONSE_TYPE.MODAL);
    expect(modalBody.data.components[0].component.value).toBe("DB保存済み表示名");
    expect(modalBody.data.components[1].component.value).toBe("octocat");
  });

  it("モーダル送信で検証済み実行者 ID を使って保存し、結果を本人のみ（非公開・メンション抑止）へ返信する", async () => {
    const savedProfile: AuthorProfileResponse = {
      ...existingProfile,
      displayName: "@everyone 変更後表示名",
      githubUsername: "octo-cat",
      githubUrl: "https://github.com/octo-cat",
      xUsername: "logeek_dev",
      xUrl: "https://x.com/logeek_dev",
      postCount: 4,
    };
    const backendFetch = vi
      .fn<ServiceBindingFetcher["fetch"]>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(savedProfile), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response("err", { status: 503 }));
    const discordFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const app = createBotApp({
      discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      nowMs: () => FIXED_NOW_MS,
    });

    const submitRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-modal-submit-1",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MODAL_SUBMIT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: PROFILE_MODAL_CUSTOM_ID,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: PROFILE_FIELD_IDS.displayName,
              value: "@everyone 変更後表示名",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: PROFILE_FIELD_IDS.githubUsername,
              value: "octo-cat",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: PROFILE_FIELD_IDS.xUsername,
              value: "logeek_dev",
            },
          },
        ],
      },
    });

    expect(await submitRes.json()).toEqual({
      type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
      data: { flags: EPHEMERAL_FLAG },
    });

    const [putUrl, putInit] = backendFetch.mock.calls[0]!;
    expect(String(putUrl)).toBe("https://backend.internal/api/internal/authors/me");
    expect(putInit?.method).toBe("PUT");
    expect(JSON.parse(String(putInit?.body))).toEqual({
      discordUserId: TEST_USER_ID,
      displayName: "@everyone 変更後表示名",
      githubUsername: "octo-cat",
      xUsername: "logeek_dev",
    });

    // 元応答の PATCH のみ（公開 FollowUp なし、Discord ID 非露出、allowed_mentions 空配列）
    expect(discordFetch).toHaveBeenCalledTimes(1);
    const discordBody = JSON.parse(String(discordFetch.mock.calls[0]?.[1]?.body));
    expect(discordBody.allowed_mentions).toEqual({ parse: [] });
    expect(discordBody.content).toContain("作者プロフィールを保存しました。");
    expect(discordBody.content).toContain("https://github.com/octo-cat");
    expect(discordBody.content).toContain("https://x.com/logeek_dev");
    expect(discordBody.content).not.toContain(TEST_USER_ID);

    // 通信エラー時は結果不明メッセージを返す
    await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-modal-submit-503",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MODAL_SUBMIT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: PROFILE_MODAL_CUSTOM_ID,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: PROFILE_FIELD_IDS.displayName,
              value: "太郎",
            },
          },
        ],
      },
    });
    expect(JSON.parse(String(discordFetch.mock.calls[1]?.[1]?.body)).content).toBe(
      UNKNOWN_PROFILE_SAVE_MESSAGE,
    );
  });

  it("権限外チャンネル・DM・不正入力はバックエンドを呼ばずにエフェメラル拒否する", async () => {
    const backendFetch = vi.fn<ServiceBindingFetcher["fetch"]>();
    const app = createBotApp({ nowMs: () => FIXED_NOW_MS });

    const dmRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-deny-dm",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      guild_id: null,
      channel_id: null,
      user: { id: TEST_USER_ID, username: "raw_user" },
      data: { type: APPLICATION_COMMAND_TYPE.CHAT_INPUT, name: PROFILE_COMMAND_NAME },
    });
    expect(await dmRes.json()).toMatchObject({
      type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: PERMISSION_DENIED_MESSAGE, flags: EPHEMERAL_FLAG },
    });

    const invalidModalRes = await sendSignedInteraction(app, makeEnv(backendFetch), {
      id: "profile-modal-invalid",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.MODAL_SUBMIT,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: {
        custom_id: PROFILE_MODAL_CUSTOM_ID,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: PROFILE_FIELD_IDS.displayName,
              value: "   ",
            },
          },
          {
            type: DISCORD_COMPONENT_TYPE.LABEL,
            component: {
              type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
              custom_id: PROFILE_FIELD_IDS.githubUsername,
              value: "https://github.com/octocat",
            },
          },
        ],
      },
    });
    const invalidBody = await invalidModalRes.json();
    expect(invalidBody.type).toBe(INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
    expect(invalidBody.data.flags).toBe(EPHEMERAL_FLAG);
    expect(invalidBody.data.content).toContain("入力内容に誤りがあります");
    expect(backendFetch).not.toHaveBeenCalled();
  });
});

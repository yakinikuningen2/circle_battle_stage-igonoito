import type { ExecutionContext as HonoExecutionContext } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UNKNOWN_REGISTRATION_MESSAGE } from "../services/backend-client";
import { createDiscordInteractionRestClient } from "./discord-rest";
import {
  DISCORD_COMPONENT_TYPE,
  EPHEMERAL_FLAG,
  INTERACTION_RESPONSE_TYPE,
  INTERACTION_TYPE,
} from "./discord-types";
import {
  createBotApp,
  MAX_INTERACTION_BYTES,
  PERMISSION_DENIED_MESSAGE,
  REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE,
  REGISTERED_EDIT_SUCCESS_MESSAGE,
  type BotWorkerBindings,
  type ServiceBindingFetcher,
} from "./interaction-handler";
import {
  DISCORD_MESSAGE_MAX_LENGTH,
  REGISTER_COMMAND_NAME,
  REGISTER_FIELD_IDS,
  REGISTER_MODAL_CUSTOM_ID,
} from "./register-modal";

const encoder = new TextEncoder();

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

interface TestKeyPair {
  publicKeyHex: string;
  privateKey: CryptoKey;
}

let keyPair: TestKeyPair;
const FIXED_NOW_MS = 1_796_800_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);
const TEST_CLIENT_ID = "111111111111111111";
const TEST_GUILD_ID = "222222222222222222";
const TEST_CHANNEL_ID = "333333333333333333";
const TEST_ROLE_ID = "444444444444444444";
const TEST_USER_ID = "555555555555555555";
const TEST_INTERNAL_SECRET = "super-secret-poc-internal-token-xyz987";
const TEST_INTERACTION_TOKEN = "super-secret-discord-interaction-token-abc123";

beforeAll(async () => {
  const generated = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in generated) || !("privateKey" in generated)) {
    throw new Error("Expected Ed25519 CryptoKeyPair");
  }
  const exported = await crypto.subtle.exportKey("raw", generated.publicKey);
  if (!(exported instanceof ArrayBuffer)) {
    throw new Error("Expected raw ArrayBuffer public key");
  }
  const rawPub = new Uint8Array(exported);
  keyPair = {
    publicKeyHex: bytesToHex(rawPub),
    privateKey: generated.privateKey,
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const signRawBody = async (
  rawBody: string,
  timestampSec: number = FIXED_NOW_SEC,
): Promise<{ signature: string; timestamp: string }> => {
  const timestamp = String(timestampSec);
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

  const flush = async () => {
    await Promise.all(pending);
  };

  return { executionCtx, flush, pending };
};

const makeEnv = (
  backendFetch: ServiceBindingFetcher["fetch"],
  overrides: Partial<BotWorkerBindings> = {},
): BotWorkerBindings => ({
  DISCORD_PUBLIC_KEY: keyPair.publicKeyHex,
  DISCORD_CLIENT_ID: TEST_CLIENT_ID,
  DISCORD_GUILD_ID: TEST_GUILD_ID,
  DISCORD_ALLOWED_CHANNEL_ID: TEST_CHANNEL_ID,
  DISCORD_ALLOWED_ROLE_ID: TEST_ROLE_ID,
  INTERNAL_API_SECRET: TEST_INTERNAL_SECRET,
  BACKEND: { fetch: backendFetch },
  ...overrides,
});

const buildModalSubmitPayload = (
  overrides: {
    id?: string;
    guild_id?: string | null;
    channel_id?: string | null;
    roles?: string[];
    title?: string;
    url?: string;
    comment?: string;
    statusValues?: string[];
    tags?: string;
  } = {},
) => ({
  id: overrides.id ?? "900000000000000001",
  application_id: TEST_CLIENT_ID,
  token: TEST_INTERACTION_TOKEN,
  type: INTERACTION_TYPE.MODAL_SUBMIT,
  guild_id: overrides.guild_id === undefined ? TEST_GUILD_ID : overrides.guild_id,
  channel_id: overrides.channel_id === undefined ? TEST_CHANNEL_ID : overrides.channel_id,
  member:
    overrides.guild_id === null
      ? null
      : {
          user: { id: TEST_USER_ID },
          roles: overrides.roles ?? [TEST_ROLE_ID],
        },
  user: overrides.guild_id === null ? { id: TEST_USER_ID } : undefined,
  data: {
    custom_id: REGISTER_MODAL_CUSTOM_ID,
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.title,
          value: overrides.title ?? "LoGeek HTTP Bot Test",
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.url,
          value: overrides.url ?? "https://example.com/project",
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.comment,
          value: overrides.comment ?? "コメントテスト",
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: {
          type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
          custom_id: REGISTER_FIELD_IDS.status,
          values: overrides.statusValues ?? ["published"],
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.tags,
          value: overrides.tags ?? "TypeScript、Hono, Cloudflare",
        },
      },
    ],
  },
});

const postSigned = async (
  app: ReturnType<typeof createBotApp>,
  rawBody: string,
  env: BotWorkerBindings,
  options: {
    timestampSec?: number;
    overrideSignature?: string;
    overrideTimestamp?: string;
    omitHeaders?: boolean;
    bodyAfterSigning?: string;
  } = {},
) => {
  const signed = await signRawBody(rawBody, options.timestampSec ?? FIXED_NOW_SEC);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (!options.omitHeaders) {
    headers["X-Signature-Ed25519"] = options.overrideSignature ?? signed.signature;
    headers["X-Signature-Timestamp"] = options.overrideTimestamp ?? signed.timestamp;
  }
  const { executionCtx, flush, pending } = createExecutionCtxCapture();
  const req = new Request("https://logeek-bot-poc.example/interactions", {
    method: "POST",
    headers,
    body: options.bodyAfterSigning ?? rawBody,
  });
  const res = await app.fetch(req, env, executionCtx);
  return { res, flush, pendingCount: pending.length };
};

describe("PoC-2 Discord HTTP Interaction Worker", () => {
  describe("Discord Activity の起動", () => {
    const command = {
      id: "788888888888888888",
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: { type: 1, name: "gacha-activity" },
    };

    it.each([
      { type: 1, name: "gacha-activity" },
      { type: 4, name: "launch" },
    ])("有効時は同じ署名・権限ガードの後で %j に起動応答し、外部I/Oは行わない", async (data) => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const fetch = vi.fn();
      const env = makeEnv(fetch, { DISCORD_GACHA_ACTIVITY_ENABLED: "true" });
      const { res, pendingCount } = await postSigned(
        app,
        JSON.stringify({ ...command, data }),
        env,
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ type: 12 });
      expect(pendingCount).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("有効化されていない場合は既存ガチャに案内するだけで起動しない", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const { res } = await postSigned(app, JSON.stringify(command), makeEnv(vi.fn()));
      const result = await res.json();
      expect(result.type).toBe(INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
      expect(result.data).toMatchObject({
        flags: EPHEMERAL_FLAG,
        content: expect.stringContaining("/gacha"),
      });
    });

    it.each([
      { guild_id: null },
      { channel_id: "111222333444555666" },
      { member: { user: { id: TEST_USER_ID }, roles: [] } },
      { application_id: "111222333444555666" },
    ])("設定の対象外なら起動を拒否する: %j", async (overrides) => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const fetch = vi.fn();
      const env = makeEnv(fetch, { DISCORD_GACHA_ACTIVITY_ENABLED: "true" });
      const { res } = await postSigned(app, JSON.stringify({ ...command, ...overrides }), env);
      expect(await res.json()).toMatchObject({
        type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: PERMISSION_DENIED_MESSAGE, flags: EPHEMERAL_FLAG },
      });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("1. Ed25519 署名検証・PING・リプレイ対策", () => {
    it("正当な署名の PING に対して PONG ({ type: 1 }) を返す", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(vi.fn());
      const raw = JSON.stringify({ id: "1", type: INTERACTION_TYPE.PING });
      const { res } = await postSigned(app, raw, env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ type: INTERACTION_RESPONSE_TYPE.PONG });
    });

    it("上限ちょうどの署名付き本文を受理する", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const raw = JSON.stringify({ type: 1 }).padEnd(MAX_INTERACTION_BYTES);
      const { res } = await postSigned(app, raw, makeEnv(vi.fn()));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ type: INTERACTION_RESPONSE_TYPE.PONG });
    });

    it("Content-Length なしの分割受信でも上限を1バイト超えた時点で読み取りを中止する", async () => {
      const cancel = vi.fn();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_INTERACTION_BYTES - 2));
          controller.enqueue(encoder.encode("あ"));
        },
        cancel,
      });
      const req = new Request("https://example.com/interactions", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit);
      expect(req.headers.has("Content-Length")).toBe(false);
      const res = await createBotApp().fetch(req, makeEnv(vi.fn()));
      expect(res.status).toBe(413);
      expect(cancel).toHaveBeenCalledOnce();
    });

    it("署名後の raw body が 1 文字でも改ざんされていれば 401 を返す", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(vi.fn());
      const raw = JSON.stringify({ id: "1", type: INTERACTION_TYPE.PING });
      const { res } = await postSigned(app, raw, env, { bodyAfterSigning: `${raw} ` });
      expect(res.status).toBe(401);
    });

    it("署名ヘッダ欠落・不正 hex・誤署名に対して 401 を返す", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(vi.fn());
      const raw = JSON.stringify({ id: "1", type: INTERACTION_TYPE.PING });

      expect((await postSigned(app, raw, env, { omitHeaders: true })).res.status).toBe(401);
      expect((await postSigned(app, raw, env, { overrideSignature: "not-hex" })).res.status).toBe(
        401,
      );
      expect(
        (await postSigned(app, raw, env, { overrideSignature: "00".repeat(64) })).res.status,
      ).toBe(401);
    });

    it("古いタイムスタンプ（リプレイ窓超過）および未来すぎるタイムスタンプを 401 で拒否する", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS, maxTimestampSkewSeconds: 300 });
      const env = makeEnv(vi.fn());
      const raw = JSON.stringify({ id: "1", type: INTERACTION_TYPE.PING });

      expect(
        (await postSigned(app, raw, env, { timestampSec: FIXED_NOW_SEC - 301 })).res.status,
      ).toBe(401);
      expect(
        (await postSigned(app, raw, env, { timestampSec: FIXED_NOW_SEC + 301 })).res.status,
      ).toBe(401);
    });
  });

  describe("2. 権限チェック（コマンド実行時・モーダル送信時の双方）", () => {
    const commandBase = {
      id: "800000000000000001",
      application_id: TEST_CLIENT_ID,
      token: TEST_INTERACTION_TOKEN,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      guild_id: TEST_GUILD_ID,
      channel_id: TEST_CHANNEL_ID,
      member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
      data: { type: 1, name: REGISTER_COMMAND_NAME },
    };

    it.each([2, 3, undefined])(
      "同名でも CHAT_INPUT 以外 (type=%s) はモーダルを開かない",
      async (type) => {
        const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
        const payload = { ...commandBase, data: { ...commandBase.data, type } };
        const { res } = await postSigned(app, JSON.stringify(payload), makeEnv(vi.fn()));
        expect(await res.json()).toMatchObject({
          type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: EPHEMERAL_FLAG },
        });
      },
    );

    it("DM・別サーバー・別チャンネル・ロール不足はコマンド実行時にエフェメラル拒否する", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(vi.fn());

      const cases = [
        { ...commandBase, guild_id: null, member: null, user: { id: TEST_USER_ID } }, // DM
        { ...commandBase, guild_id: "999999999999999999" }, // 別サーバー
        { ...commandBase, channel_id: "999999999999999999" }, // 別チャンネル
        { ...commandBase, member: { user: { id: TEST_USER_ID }, roles: ["888888888888888888"] } }, // ロールなし
      ];

      for (const payload of cases) {
        const { res } = await postSigned(app, JSON.stringify(payload), env);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: PERMISSION_DENIED_MESSAGE, flags: EPHEMERAL_FLAG },
        });
      }
    });

    it("モーダル送信時にも権限を再検証し、拒否時は Backend を呼ばない", async () => {
      const backendFetch = vi.fn();
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(backendFetch);

      const deniedPayloads = [
        buildModalSubmitPayload({ id: "901", guild_id: null }), // DM
        buildModalSubmitPayload({ id: "902", channel_id: "999999999999999999" }),
        buildModalSubmitPayload({ id: "903", roles: [] }),
      ];

      for (const payload of deniedPayloads) {
        const { res, flush } = await postSigned(app, JSON.stringify(payload), env);
        await flush();
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          type: number;
          data: { content: string; flags: number };
        };
        expect(body.type).toBe(INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
        expect(body.data.content).toBe(PERMISSION_DENIED_MESSAGE);
        expect(body.data.flags).toBe(EPHEMERAL_FLAG);
      }
      expect(backendFetch).not.toHaveBeenCalled();
    });
  });

  describe("/gacha からLOGを開く", () => {
    const command = {
      ...buildModalSubmitPayload(),
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      data: { type: 1, name: "gacha" },
    };
    const web = { LOG_WEB_ORIGIN: "https://log.example.com/" };

    it("署名済みのコマンドに本人だけが見える固定リンクを返し、再送されても抽選・登録・通知しない", async () => {
      const fetch = vi.fn();
      const sendPublicFollowUp = vi.fn();
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: {
          editOriginalResponse: vi.fn(),
          sendPublicFollowUp,
          getOriginalContent: vi.fn(),
        },
      });
      for (const activity of ["true", "false"]) {
        const { res, pendingCount } = await postSigned(
          app,
          JSON.stringify(command),
          makeEnv(fetch, { ...web, DISCORD_GACHA_ACTIVITY_ENABLED: activity }),
        );
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({
          type: INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            flags: EPHEMERAL_FLAG,
            allowed_mentions: { parse: [] },
            content: expect.stringContaining("LOG"),
            embeds: [],
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    style: 5,
                    label: "お題ガチャを引く",
                    url: "https://log.example.com/?gacha=1",
                  },
                ],
              },
            ],
          },
        });
        expect(pendingCount).toBe(0);
        for (const value of [TEST_USER_ID, TEST_INTERACTION_TOKEN, TEST_INTERNAL_SECRET])
          expect(JSON.stringify(body)).not.toContain(value);
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(sendPublicFollowUp).not.toHaveBeenCalled();
    });

    it.each([
      undefined,
      "http://log.example.com",
      "https://log.example.com/path",
      "https://log.example.com?next=x",
      "https://log.example.com/#frag",
      "https://user:pass@log.example.com",
      "https://log.example.com:abc",
      "not a URL",
    ])("未設定・不正なLOGの配信先ではリンクだけを無効にする: %s", async (origin) => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const backend = vi.fn();
      const env = makeEnv(backend, { LOG_WEB_ORIGIN: origin });
      const { res } = await postSigned(app, JSON.stringify(command), env);
      expect(await res.json()).toMatchObject({
        type: 4,
        data: {
          flags: EPHEMERAL_FLAG,
          content: expect.stringContaining("開けません"),
          components: [],
        },
      });
      const ping = await postSigned(app, JSON.stringify({ type: INTERACTION_TYPE.PING }), env);
      expect(await ping.res.json()).toEqual({ type: 1 });
      expect(backend).not.toHaveBeenCalled();
    });

    it("署名、アプリ、サーバー、チャンネル、ロール、本人を確認してからリンクを返す", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(vi.fn(), web);
      const unsigned = await postSigned(app, JSON.stringify(command), env, { omitHeaders: true });
      expect(unsigned.res.status).toBe(401);
      for (const changes of [
        { application_id: "123" },
        { guild_id: null },
        { guild_id: "123" },
        { channel_id: "123" },
        { member: { roles: [TEST_ROLE_ID] } },
        { member: { ...command.member, roles: [] } },
      ]) {
        const { res } = await postSigned(app, JSON.stringify({ ...command, ...changes }), env);
        expect(await res.json()).toEqual({
          type: 4,
          data: { content: PERMISSION_DENIED_MESSAGE, flags: EPHEMERAL_FLAG },
        });
      }
    });
  });

  it("LOGで確定済みの挑戦を署名付き /challenge で確認・リタイアし、古いボタンで再開しない", async () => {
    const { transition } = await import("../../../backend/src/services/gacha");
    const { gachaActionSchema, gachaStateSchema } = await import("@logeek/shared");
    const draw = {
      id: crypto.randomUUID(),
      theme: "猫",
      format: "ゲーム",
      rule: "音が鳴る",
      level: "easy",
    };
    let state = gachaStateSchema.parse({
      active: { ...draw, startedAt: new Date(FIXED_NOW_MS).toISOString(), endsAt: null },
      history: [draw],
      completedPostId: null,
    });
    const requests: unknown[] = [];
    const env = makeEnv(
      async (_, init) => {
        const request = JSON.parse(String(init?.body));
        requests.push(request);
        expect(request.discordId).toBe(TEST_USER_ID);
        if (request.action) {
          const parsed = gachaActionSchema.parse(request.action);
          state = transition(state, parsed, new Date(FIXED_NOW_MS));
        }
        return Response.json(state);
      },
      { LOG_WEB_ORIGIN: "https://log.example.com" },
    );
    type Panel = {
      content: string;
      embeds: { fields: { value: string }[] }[];
      components: { components: { label: string; custom_id: string }[] }[];
    };
    const replies: Panel[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_, init) => {
      expect(init?.method).toBe("PATCH");
      const body = JSON.parse(String(init?.body));
      expect(body.allowed_mentions).toEqual({ parse: [] });
      replies.push(body);
      return Response.json({});
    });
    const app = createBotApp({
      nowMs: () => FIXED_NOW_MS,
      discordRestClient: createDiscordInteractionRestClient({ fetchFn }),
    });
    let seq = 800000000000000100n;
    async function run(name: string) {
      const slash = !name.startsWith("gacha:");
      const payload = {
        ...buildModalSubmitPayload(),
        member: {
          nick: "りん",
          roles: [TEST_ROLE_ID],
          user: { id: TEST_USER_ID, avatar: "a".repeat(32) },
        },
        id: String(++seq),
        type: slash ? INTERACTION_TYPE.APPLICATION_COMMAND : INTERACTION_TYPE.MESSAGE_COMPONENT,
        data: slash ? { type: 1, name } : { custom_id: name, component_type: 2 },
      };
      const { res, flush } = await postSigned(app, JSON.stringify(payload), env);
      expect(await res.json()).toEqual(
        slash ? { type: 5, data: { flags: EPHEMERAL_FLAG } } : { type: 6 },
      );
      await flush();
      return replies.pop()!;
    }
    const button = (panel: Panel, label: string) =>
      panel.components.flatMap((row) => row.components).find((b) => b.label === label)!.custom_id;
    const status = await run("challenge");
    expect(status.content).toContain("挑戦中");
    expect(status.embeds[0]?.fields.map((field) => field.value)).toEqual([
      "猫",
      "ゲーム",
      "音が鳴る",
    ]);
    const confirm = await run(button(status, "リタイア"));
    expect(state.active?.id).toBe(draw.id);
    const done = await run(button(confirm, "リタイアする"));
    expect(state.active).toBeNull();
    expect(done.components[0]?.components[0]).toMatchObject({
      label: "お題ガチャを引く",
      url: "https://log.example.com/?gacha=1",
    });
    const old = await run(`gacha:${TEST_USER_ID}:start:${draw.id}:0:0`);
    expect(old.components).toEqual([done.components[0]]);
    expect(requests).toEqual([
      { discordId: TEST_USER_ID },
      { discordId: TEST_USER_ID },
      {
        discordId: TEST_USER_ID,
        interactionId: "800000000000000103",
        action: { type: "retire", id: draw.id },
      },
    ]);
    expect(state.active).toBeNull();
  });

  it("旧パネルでも所有者とサーバー・チャンネル・ロールを検証する", async () => {
    const backend = vi.fn();
    const sendPublicFollowUp = vi.fn();
    const app = createBotApp({
      nowMs: () => FIXED_NOW_MS,
      discordRestClient: {
        editOriginalResponse: vi.fn(),
        sendPublicFollowUp,
        getOriginalContent: vi.fn(),
      },
    });
    const click = {
      ...buildModalSubmitPayload(),
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      data: {
        custom_id: `gacha:${TEST_USER_ID}:retire:${crypto.randomUUID()}:0:0`,
        component_type: 2,
      },
    };
    const alien = await postSigned(
      app,
      JSON.stringify({ ...click, member: { ...click.member, user: { id: "999999999999999999" } } }),
      makeEnv(backend),
    );
    expect(await alien.res.json()).toMatchObject({
      data: { content: expect.stringContaining("本人"), flags: EPHEMERAL_FLAG },
    });
    for (const change of [
      { channel_id: "999999999999999999" },
      { member: { ...click.member, roles: [] } },
    ]) {
      const response = await postSigned(
        app,
        JSON.stringify({ ...click, ...change }),
        makeEnv(backend),
      );
      expect(await response.res.json()).toMatchObject({
        data: { content: PERMISSION_DENIED_MESSAGE },
      });
    }
    const denied = await postSigned(
      app,
      JSON.stringify({ ...click, guild_id: null }),
      makeEnv(backend),
    );
    expect(await denied.res.json()).toMatchObject({ data: { content: PERMISSION_DENIED_MESSAGE } });
    expect(backend).not.toHaveBeenCalled();
    expect(sendPublicFollowUp).not.toHaveBeenCalled();
  });
  it("挑戦中の登録成功で本人には解放を案内し、公開通知にはお題を添える", async () => {
    const editOriginalResponse = vi.fn();
    const sendPublicFollowUp = vi.fn();
    const app = createBotApp({
      nowMs: () => FIXED_NOW_MS,
      discordRestClient: { editOriginalResponse, sendPublicFollowUp, getOriginalContent: vi.fn() },
    });
    const backend = vi.fn(async () =>
      Response.json(
        {
          id: crypto.randomUUID(),
          title: "猫日記",
          url: "https://example.com/work",
          status: "wip",
          comment: "",
          tags: [],
          ogpImageUrl: null,
          createdAt: new Date(FIXED_NOW_MS).toISOString(),
          updatedAt: new Date(FIXED_NOW_MS).toISOString(),
          prompt: { theme: "猫", format: "日記", rule: "音が鳴る", level: "easy" },
        },
        { status: 201 },
      ),
    );
    const challengeId = crypto.randomUUID();
    const active = {
      id: challengeId,
      theme: "猫",
      format: "日記",
      rule: "音が鳴る",
      level: "easy",
      startedAt: new Date(FIXED_NOW_MS).toISOString(),
      endsAt: null,
    };
    const state = () => Response.json({ history: [], active, completedPostId: null });
    const submit = buildModalSubmitPayload();
    const command = {
      ...submit,
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      data: { name: "register", type: 1, options: [{ name: "challenge", value: true, type: 5 }] },
    };
    const missing = await postSigned(
      app,
      JSON.stringify(command),
      makeEnv(async () => Response.json({ active: null, history: [], completedPostId: null })),
    );
    expect(await missing.res.json()).toMatchObject({ type: 4, data: { flags: EPHEMERAL_FLAG } });
    const modal = await postSigned(
      app,
      JSON.stringify(command),
      makeEnv(async () => state()),
    );
    const { data } = (await modal.res.json()) as {
      data: {
        custom_id: string;
        components: Array<{
          component?: {
            custom_id?: string;
            options?: Array<{ value: string; default?: boolean }>;
          };
        }>;
      };
    };
    expect(data.custom_id).toBe("register-post-modal:" + challengeId);
    const statusSelect = data.components.find((comp) => comp.component?.custom_id === "status");
    expect(statusSelect?.component?.options).toEqual([
      { label: "公開済み", value: "published", default: true },
    ]);

    const wipSubmit = {
      ...submit,
      data: {
        ...submit.data,
        custom_id: data.custom_id,
        components: submit.data.components.map((comp) =>
          comp.component.custom_id === "status"
            ? { ...comp, component: { ...comp.component, values: ["wip"] } }
            : comp,
        ),
      },
    };
    const backendOnWip = vi.fn();
    const wipRes = await postSigned(app, JSON.stringify(wipSubmit), makeEnv(backendOnWip));
    expect(wipRes.res.status).toBe(200);
    expect(backendOnWip).not.toHaveBeenCalled();

    const inputs: unknown[] = [];
    const { flush } = await postSigned(
      app,
      JSON.stringify({ ...submit, data: { ...submit.data, custom_id: data.custom_id } }),
      makeEnv(async (_, init) => {
        inputs.push(JSON.parse(String(init?.body)));
        return backend();
      }),
    );
    await flush();
    expect(inputs[0]).toMatchObject({
      challengeId,
      status: "published",
      authorDiscordId: TEST_USER_ID,
    });
    expect(editOriginalResponse.mock.calls[0]?.[2]).toContain("/gacha");
    expect(sendPublicFollowUp.mock.calls[0]?.[2]).toContain("猫 × 日記 × 音が鳴る");
  });

  describe("3. /register モーダル仕様と入力バリデーション", () => {
    it("権限通過した /register に対し PR #42 準拠の Label(18) + StringSelect(3) モーダルを即時返却する", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(vi.fn());
      const payload = {
        id: "800000000000000002",
        application_id: TEST_CLIENT_ID,
        token: TEST_INTERACTION_TOKEN,
        type: INTERACTION_TYPE.APPLICATION_COMMAND,
        guild_id: TEST_GUILD_ID,
        channel_id: TEST_CHANNEL_ID,
        member: { user: { id: TEST_USER_ID }, roles: [TEST_ROLE_ID] },
        data: { type: 1, name: REGISTER_COMMAND_NAME },
      };

      const { res } = await postSigned(app, JSON.stringify(payload), env);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        type: number;
        data: {
          custom_id: string;
          title: string;
          components: Array<{
            type: number;
            label: string;
            component: {
              type: number;
              custom_id: string;
              required?: boolean;
              options?: Array<{ label: string; value: string; default?: boolean }>;
            };
          }>;
        };
      };

      expect(body.type).toBe(INTERACTION_RESPONSE_TYPE.MODAL);
      expect(body.data.custom_id).toBe(REGISTER_MODAL_CUSTOM_ID);
      expect(body.data.components).toHaveLength(5);
      expect(body.data.components.every((c) => c.type === DISCORD_COMPONENT_TYPE.LABEL)).toBe(true);

      const statusComp = body.data.components[3]?.component;
      expect(statusComp?.type).toBe(DISCORD_COMPONENT_TYPE.STRING_SELECT);
      expect(statusComp?.custom_id).toBe(REGISTER_FIELD_IDS.status);
      expect(statusComp?.required).toBe(false);
      expect(statusComp?.options).toEqual([
        { label: "開発中", value: "wip", default: true },
        { label: "公開済み", value: "published" },
      ]);
    });

    it("入力不正時は Backend を呼ばず即時エフェメラルでバリデーションエラーを返す", async () => {
      const backendFetch = vi.fn();
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const env = makeEnv(backendFetch);

      const invalidPayload = buildModalSubmitPayload({
        title: "   ",
        url: "javascript:alert(1)",
        statusValues: ["invalid"],
      });

      const { res, flush } = await postSigned(app, JSON.stringify(invalidPayload), env);
      await flush();
      expect(res.status).toBe(200);
      const body = (await res.json()) as { type: number; data: { content: string; flags: number } };
      expect(body.type).toBe(INTERACTION_RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE);
      expect(body.data.flags).toBe(EPHEMERAL_FLAG);
      expect(body.data.content).toContain("入力内容に誤りがあります。");
      expect(body.data.content).toContain(
        "公開ステータスは「開発中」または「公開済み」を選択してください。",
      );
      expect(backendFetch).not.toHaveBeenCalled();
    });
  });

  describe("4. 正常系 E2E（即時エフェメラル defer → Service Binding → 元応答編集 → 公開 FollowUp）", () => {
    it("PR #42 の2段階応答・Service Binding認証・Idempotency-Key・allowed_mentions空配列・2000文字制限を満たす", async () => {
      const discordCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> =
        [];
      const mockDiscordFetch: typeof fetch = vi.fn(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        discordCalls.push({ url, method: init?.method ?? "GET", body });
        return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
      });

      const backendRequests: Array<{
        url: string;
        headers: Headers;
        body: Record<string, unknown>;
      }> = [];
      const longUrl = `https://example.com/${"a".repeat(1950)}`;
      const mockBackendFetch: ServiceBindingFetcher["fetch"] = vi.fn(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        backendRequests.push({ url, headers, body });
        return new Response(
          JSON.stringify({
            id: "11111111-1111-4111-8111-111111111111",
            title: body.title,
            url: body.url,
            comment: body.comment,
            status: body.status,
            tags: body.tags,
            ogpImageUrl: null,
            createdAt: "2026-12-09T11:00:00.000Z",
            updatedAt: "2026-12-09T11:00:00.000Z",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      });

      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: createDiscordInteractionRestClient({ fetchFn: mockDiscordFetch }),
      });
      const env = makeEnv(mockBackendFetch);

      // status 未選択 -> wip 既定値、全角読点含むタグ、長い URL
      const payload = buildModalSubmitPayload({
        id: "910000000000000001",
        url: longUrl,
        statusValues: [],
        tags: "TypeScript、Hono, Next.js",
      });

      const { res, flush, pendingCount } = await postSigned(app, JSON.stringify(payload), env);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: EPHEMERAL_FLAG },
      });
      expect(pendingCount).toBe(1);

      await flush();

      // Backend への Service Binding 呼び出し確認
      expect(backendRequests).toHaveLength(1);
      expect(backendRequests[0]?.url).toBe("https://backend.internal/api/posts");
      expect(backendRequests[0]?.headers.get("X-Internal-Secret")).toBe(TEST_INTERNAL_SECRET);
      expect(backendRequests[0]?.headers.get("Idempotency-Key")).toBe("910000000000000001");
      // API へ送信するデータ自体は切り詰めない
      expect(backendRequests[0]?.body.url).toBe(longUrl);
      expect(backendRequests[0]?.body.status).toBe("wip");
      expect(backendRequests[0]?.body.tags).toEqual(["TypeScript", "Hono", "Next.js"]);

      // Discord 2段階通知確認
      expect(discordCalls).toHaveLength(2);
      // 1) 元エフェメラル応答の編集
      expect(discordCalls[0]?.method).toBe("PATCH");
      expect(discordCalls[0]?.url).toContain("/messages/@original");
      expect(discordCalls[0]?.body).toEqual({ content: REGISTERED_EDIT_SUCCESS_MESSAGE });

      // 2) 公開 FollowUp（flags なし、allowed_mentions.parse: []、日本語ステータス、2000 文字制限）
      expect(discordCalls[1]?.method).toBe("POST");
      expect(
        discordCalls[1]?.url.endsWith(`/webhooks/${TEST_CLIENT_ID}/${TEST_INTERACTION_TOKEN}`),
      ).toBe(true);
      expect(discordCalls[1]?.body.flags).toBeUndefined();
      expect(discordCalls[1]?.body.allowed_mentions).toEqual({ parse: [] });
      const content = String(discordCalls[1]?.body.content ?? "");
      expect(content.length).toBeLessThanOrEqual(DISCORD_MESSAGE_MAX_LENGTH);
      expect(content).toContain("作品を登録しました！");
      expect(content).toContain("・URL: https://example.com/");
    });
  });

  describe("5. 異常系・重複処理・通知失敗と DB 失敗の区別・機密非露出", () => {
    it("Backend タイムアウト・500/CPU 強制終了時は非公開で結果不明メッセージのみ返し公開 FollowUp しない", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const runCase = async (
        id: string,
        backendFetch: ServiceBindingFetcher["fetch"],
        timeoutMs = 10_000,
      ) => {
        const discordCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
        const mockDiscordFetch: typeof fetch = vi.fn(async (_input, init) => {
          if (init?.method === "GET") return Response.json({ flags: 192, content: "" });
          discordCalls.push({
            method: init?.method ?? "GET",
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          return new Response("{}", { status: 200 });
        });

        const app = createBotApp({
          nowMs: () => FIXED_NOW_MS,
          backendTimeoutMs: timeoutMs,
          discordRestClient: createDiscordInteractionRestClient({ fetchFn: mockDiscordFetch }),
        });
        const env = makeEnv(backendFetch);
        const { res, flush } = await postSigned(
          app,
          JSON.stringify(buildModalSubmitPayload({ id })),
          env,
        );
        expect(res.status).toBe(200);
        await flush();
        return discordCalls;
      };

      // (a) タイムアウト
      const timeoutCalls = await runCase("920001", async () => new Promise<Response>(() => {}), 40);
      expect(timeoutCalls).toHaveLength(1);
      expect(timeoutCalls[0]?.method).toBe("PATCH");
      expect(timeoutCalls[0]?.body.content).toBe(UNKNOWN_REGISTRATION_MESSAGE);
      expect(errorSpy.mock.lastCall?.[1]).toMatchObject({ registrationStatus: "unknown" });

      // (b) Backend 503 (CPU 上限 1102 相当)
      const cpuFailCalls = await runCase(
        "920002",
        async () => new Response("Worker exceeded resource limits", { status: 503 }),
      );
      expect(cpuFailCalls).toHaveLength(1);
      expect(cpuFailCalls[0]?.method).toBe("PATCH");
      expect(cpuFailCalls[0]?.body.content).toBe(UNKNOWN_REGISTRATION_MESSAGE);

      // (c) Backend 401 認証エラー
      const authFailCalls = await runCase(
        "920003",
        async () =>
          new Response(
            JSON.stringify({ error: { code: "UNAUTHORIZED", message: "unauthorized" } }),
            {
              status: 401,
            },
          ),
      );
      expect(authFailCalls).toHaveLength(1);
      expect(authFailCalls[0]?.body.content).toContain("認証に失敗しました");

      // (d) 201 登録済みだが不正 JSON（登録結果不明と明確に区別）
      const bad201Calls = await runCase(
        "920004",
        async () => new Response("not-json", { status: 201 }),
      );
      expect(bad201Calls).toHaveLength(1);
      expect(bad201Calls[0]?.method).toBe("PATCH");
      expect(bad201Calls[0]?.body.content).toBe(
        "作品は登録されました。詳細を表示できなかったため、作品一覧で確認してください。",
      );

      // 機密情報がログに一切出力されていないこと
      const allLogged = JSON.stringify(errorSpy.mock.calls);
      expect(allLogged).not.toContain(TEST_INTERACTION_TOKEN);
      expect(allLogged).not.toContain(TEST_INTERNAL_SECRET);
      expect(allLogged).not.toContain(keyPair.publicKeyHex);
    });

    it.each([
      [201, "registered"],
      [400, "not_registered"],
      [401, "not_registered"],
      [403, "not_registered"],
      [503, "unknown"],
      [0, "unknown"],
    ] as const)(
      "Backend %i と非公開返信失敗で同じ登録状態 %s を記録する",
      async (status, registrationStatus) => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const app = createBotApp({
          nowMs: () => FIXED_NOW_MS,
          backendTimeoutMs: status === 0 ? 40 : 10000,
          discordRestClient: createDiscordInteractionRestClient({
            fetchFn: async (_, init) =>
              init?.method === "GET"
                ? Response.json({ content: "" })
                : new Response(null, { status: 500 }),
          }),
        });
        const env = makeEnv(async () =>
          status === 0 ? new Promise<Response>(() => {}) : new Response("not-json", { status }),
        );
        const { flush } = await postSigned(app, JSON.stringify(buildModalSubmitPayload()), env);
        await flush();
        expect(log).toHaveBeenCalledTimes(2);
        expect(log.mock.calls[0]?.[1]).toMatchObject({ registrationStatus });
        expect(log.mock.calls[1]?.[1]).toMatchObject({
          phase: "edit_original_after_backend_error",
          registrationStatus,
        });
      },
    );

    it("公開通知失敗の案内を再送時の503や201で上書きせず、公開通知を再試行しない", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const discordCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
      const mockDiscordFetch: typeof fetch = vi.fn(async (_input, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") return Response.json({ content: discordCalls.at(-1)?.body.content });
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        discordCalls.push({ method, body });
        if (method === "POST") {
          return new Response("Discord internal error", { status: 500 });
        }
        return new Response("{}", { status: 200 });
      });

      let attempts = 0;
      const mockBackendFetch: ServiceBindingFetcher["fetch"] = vi.fn(async () => {
        attempts++;
        if (attempts === 2) return new Response(null, { status: 503 });
        return new Response(
          attempts === 4
            ? "not-json"
            : JSON.stringify({
                id: "22222222-2222-4222-8222-222222222222",
                title: "LoGeek HTTP Bot Test",
                url: "https://example.com/project",
                comment: "コメントテスト",
                status: "published",
                tags: ["TypeScript"],
                ogpImageUrl: null,
                createdAt: "2026-12-09T11:00:00.000Z",
                updatedAt: "2026-12-09T11:00:00.000Z",
              }),
          { status: 201, headers: attempts > 1 ? { "Idempotency-Replayed": "true" } : {} },
        );
      });

      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: createDiscordInteractionRestClient({ fetchFn: mockDiscordFetch }),
      });
      const env = makeEnv(mockBackendFetch);
      const { res, flush } = await postSigned(
        app,
        JSON.stringify(buildModalSubmitPayload({ id: "930001" })),
        env,
      );
      expect(res.status).toBe(200);
      await flush();

      // 1) PATCH @original (登録確定) -> 2) POST followup (500 失敗) -> 3) PATCH @original (公開通知失敗フォールバック)
      expect(discordCalls).toHaveLength(3);
      expect(discordCalls[0]?.method).toBe("PATCH");
      expect(discordCalls[0]?.body.content).toBe(REGISTERED_EDIT_SUCCESS_MESSAGE);
      expect(discordCalls[1]?.method).toBe("POST");
      expect(discordCalls[2]?.method).toBe("PATCH");
      expect(discordCalls[2]?.body.content).toBe(REGISTERED_BUT_PUBLIC_NOTIFY_FAILED_MESSAGE);

      // 503、正常な再送、201 本文が壊れた再送の順で確認する。
      const raw = JSON.stringify(buildModalSubmitPayload({ id: "930001" }));
      for (let i = 0; i < 3; i++) {
        const replay = await postSigned(app, raw, env);
        await replay.flush();
        expect(discordCalls).toHaveLength(3);
      }
      expect(mockBackendFetch).toHaveBeenCalledTimes(4);
      expect(mockDiscordFetch).toHaveBeenCalledTimes(6);

      const allLogged = JSON.stringify(errorSpy.mock.calls);
      expect(allLogged).not.toContain(TEST_INTERACTION_TOKEN);
      expect(allLogged).not.toContain(TEST_INTERNAL_SECRET);
      expect(allLogged).not.toContain("discord.com/api");
    });

    it.each(["保留", "結果不明"])(
      "初回が%sなら再送201で非公開返信だけを登録済みに更新する",
      async (initial) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        let content = "";
        const edits: string[] = [];
        const discordFetch = vi.fn<typeof fetch>(async (url, init) => {
          if (init?.method === "GET") {
            return Response.json(content ? { content } : { flags: 192 });
          }
          if (init?.method === "PATCH") {
            content = JSON.parse(String(init.body)).content;
            edits.push(content);
          }
          return Response.json({});
        });
        const app = createBotApp({
          nowMs: () => FIXED_NOW_MS,
          discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
        });
        const raw = JSON.stringify(buildModalSubmitPayload({ id: "930002" }));
        if (initial === "結果不明") {
          const first = await postSigned(
            app,
            raw,
            makeEnv(async () => new Response(null, { status: 503 })),
          );
          await first.flush();
          expect(content).toBe(UNKNOWN_REGISTRATION_MESSAGE);
        }
        const replay = await postSigned(
          app,
          raw,
          makeEnv(async (_, init) =>
            Response.json(
              {
                ...JSON.parse(String(init?.body)),
                id: "33333333-3333-4333-8333-333333333333",
                ogpImageUrl: null,
                createdAt: "2026-12-09T11:00:00.000Z",
                updatedAt: "2026-12-09T11:00:00.000Z",
              },
              { status: 201, headers: { "Idempotency-Replayed": "true" } },
            ),
          ),
        );
        await replay.flush();
        expect(edits).toEqual(
          initial === "保留"
            ? [REGISTERED_EDIT_SUCCESS_MESSAGE]
            : [UNKNOWN_REGISTRATION_MESSAGE, REGISTERED_EDIT_SUCCESS_MESSAGE],
        );
        expect(discordFetch.mock.calls.map(([, init]) => init?.method)).toEqual(
          edits.flatMap(() => ["GET", "PATCH"]),
        );
        for (const [url] of discordFetch.mock.calls)
          expect(String(url).endsWith("/messages/@original")).toBe(true);
      },
    );

    it("元応答の読み取り失敗時は上書きせず、機密を記録しない", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchFn = vi.fn<typeof fetch>(async () => new Response(TEST_INTERACTION_TOKEN));
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: createDiscordInteractionRestClient({ fetchFn }),
      });
      const result = await postSigned(
        app,
        JSON.stringify(buildModalSubmitPayload()),
        makeEnv(async () => new Response(null, { status: 503 })),
      );
      await result.flush();
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ method: "GET", redirect: "manual" });
      expect(log.mock.lastCall?.[1]).toMatchObject({
        operation: "get_original",
        reason: "invalid_response",
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(TEST_INTERACTION_TOKEN);
    });

    it("suppresses public follow-up for concurrent replays", async () => {
      const calls: string[] = [];
      const discordFetch: typeof fetch = vi.fn(async (_input, init) => {
        calls.push(init?.method ?? "GET");
        if (init?.method === "GET")
          return Response.json({ content: REGISTERED_EDIT_SUCCESS_MESSAGE });
        return new Response("{}", { status: 200 });
      });
      let count = 0;
      const backendFetch: ServiceBindingFetcher["fetch"] = vi.fn(async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("Idempotency-Key")).toBe("940001");
        const replay = count++ > 0;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "33333333-3333-4333-8333-333333333333",
            ...body,
            ogpImageUrl: null,
            createdAt: "2026-12-09T11:00:00.000Z",
            updatedAt: "2026-12-09T11:00:00.000Z",
          }),
          { status: 201, headers: replay ? { "Idempotency-Replayed": "true" } : {} },
        );
      });
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      });
      const raw = JSON.stringify(buildModalSubmitPayload({ id: "940001" }));
      const [first, second] = await Promise.all([
        postSigned(app, raw, makeEnv(backendFetch)),
        postSigned(app, raw, makeEnv(backendFetch)),
      ]);
      await Promise.all([first.flush(), second.flush()]);
      expect(backendFetch).toHaveBeenCalledTimes(2);
      expect(calls.filter((method) => method === "POST")).toHaveLength(1);
      expect(calls.filter((method) => method === "PATCH")).toHaveLength(1);
    });

    it("rejects backend redirects without following them", async () => {
      const discordFetch = vi.fn<typeof fetch>(async () => Response.json({ content: "" }));
      const backendFetch: ServiceBindingFetcher["fetch"] = vi.fn(async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, { status: 302, headers: { location: "https://example.com/" } });
      });
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: createDiscordInteractionRestClient({ fetchFn: discordFetch }),
      });
      const result = await postSigned(
        app,
        JSON.stringify(buildModalSubmitPayload({ id: "940002" })),
        makeEnv(backendFetch),
      );
      await result.flush();
      expect(backendFetch).toHaveBeenCalledTimes(1);
      expect(discordFetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(discordFetch.mock.calls[1]?.[1]?.body)).content).toBe(
        UNKNOWN_REGISTRATION_MESSAGE,
      );
    });
  });
});

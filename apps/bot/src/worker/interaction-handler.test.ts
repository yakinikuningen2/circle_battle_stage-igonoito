import type { ExecutionContext as HonoExecutionContext } from "hono";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CHALLENGE_POST_NOT_PUBLISHED_MESSAGE,
  DUPLICATE_POST_URL_MESSAGE,
  UNKNOWN_REGISTRATION_MESSAGE,
} from "../services/backend-client";
import { RegisterDraft } from "./register-draft";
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

  it("署名付きの抽選・再抽選・確定・ロック・状況確認・リタイア・再開を実際の状態遷移とDiscord返信形式で検証する", async () => {
    const { transition } = await import("../../../backend/src/services/gacha");
    const { gachaActionSchema, gachaStateSchema } = await import("@logeek/shared");
    let state = gachaStateSchema.parse({ active: null, history: [], completedPostId: null });
    const env = makeEnv(async (_, init) => {
      const { action, discordId, challenger } = JSON.parse(String(init?.body));
      if (action?.type === "start")
        expect(challenger).toEqual({ displayName: "りん", avatar: "a".repeat(32) });
      else expect(challenger).toBeUndefined();
      expect(discordId).toBe(TEST_USER_ID);
      if (action) {
        const parsed = gachaActionSchema.parse(action);
        try {
          state = transition(state, parsed, new Date(FIXED_NOW_MS));
        } catch (error) {
          if ((error as { statusCode: number }).statusCode === 409)
            return new Response(null, { status: 409 });
          throw error;
        }
      }
      return Response.json(state);
    });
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
    const first = await run("gacha");
    expect(first.embeds[0]!.fields).toHaveLength(3);
    const list = await run(button(first, "お題一覧"));
    expect(list.content).toContain("ギャンブル、なぞなぞ");
    expect(list.content).toContain("使うほど変化する");
    expect(state.history).toHaveLength(1);
    const back = await run(button(list, "ガチャに戻る"));
    expect(back.embeds).toEqual(first.embeds);
    const next = await run(button(back, "引き直す"));
    expect(next.embeds).not.toEqual(first.embeds);
    const start = button(next, "挑戦する");
    const locked = await run(start);
    expect(locked.content).toContain("挑戦中");
    const challengeId = state.active?.id;
    expect(challengeId).toBeTruthy();
    expect((await run(start)).embeds).toEqual(locked.embeds);
    expect((await run("gacha")).content).toContain("新しいお題を引けません");
    expect(state.active?.id).toBe(challengeId);
    const status = await run("challenge");
    expect(status.embeds).toEqual(locked.embeds);
    const confirm = await run(button(status, "リタイア"));
    expect(state.active?.id).toBe(challengeId);
    await run(button(confirm, "リタイアする"));
    await run(start);
    expect(state.active).toBeNull();
    expect((await run("gacha")).embeds).not.toEqual(next.embeds);
    expect(state.history).toHaveLength(3);
  });

  it("/gacha とボタン操作では署名済みの本人のIDを使い、非公開パネルを更新する", async () => {
    const editOriginalResponse = vi.fn();
    const sendPublicFollowUp = vi.fn();
    const app = createBotApp({
      nowMs: () => FIXED_NOW_MS,
      discordRestClient: { editOriginalResponse, sendPublicFollowUp, getOriginalContent: vi.fn() },
    });
    const requests: unknown[] = [];
    const draw = {
      id: crypto.randomUUID(),
      theme: "猫",
      format: "ゲーム",
      rule: "音が鳴る",
      level: "easy",
    };
    const backend = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ path: new URL(String(url)).pathname, body: JSON.parse(String(init?.body)) });
      return Response.json({ active: null, history: [draw], completedPostId: null });
    });
    const payload = {
      ...buildModalSubmitPayload(),
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      data: { type: 1, name: "gacha" },
    };
    const { res, flush } = await postSigned(app, JSON.stringify(payload), makeEnv(backend));
    expect(await res.json()).toMatchObject({ type: 5, data: { flags: EPHEMERAL_FLAG } });
    await flush();
    const panel = editOriginalResponse.mock.calls[0]?.[2];
    expect(panel.embeds[0].fields.map((field: { value: string }) => field.value)).toEqual([
      "猫",
      "ゲーム",
      "音が鳴る",
    ]);
    const click = {
      ...payload,
      id: "800000000000000051",
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      data: { custom_id: panel.components[1].components[0].custom_id, component_type: 2 },
    };
    const update = await postSigned(app, JSON.stringify(click), makeEnv(backend));
    expect(await update.res.json()).toEqual({ type: 6 });
    await update.flush();
    const path = "/api/internal/activity/gacha";
    expect(requests).toEqual([
      {
        path,
        body: {
          discordId: TEST_USER_ID,
          interactionId: payload.id,
          action: { type: "roll", level: "easy" },
        },
      },
      {
        path,
        body: {
          discordId: TEST_USER_ID,
          interactionId: click.id,
          action: { type: "draw", level: "easy", previous: draw.id, locked: [] },
        },
      },
    ]);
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
    expect(backend).toHaveBeenCalledTimes(2);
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

  it.each([false, true])(
    "既存作品の挑戦完了は再送=%sでも新規作品として通知しない",
    async (replay) => {
      const editOriginalResponse = vi.fn();
      const sendPublicFollowUp = vi.fn();
      const getOriginalContent = vi.fn().mockResolvedValue("");
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: { editOriginalResponse, sendPublicFollowUp, getOriginalContent },
      });
      const submit = buildModalSubmitPayload();
      const challengeId = crypto.randomUUID();
      const { res, flush } = await postSigned(
        app,
        JSON.stringify({
          ...submit,
          data: { ...submit.data, custom_id: "register-post-modal:" + challengeId },
        }),
        makeEnv(async (_url, init) => {
          const input = JSON.parse(String(init?.body));
          expect(input.challengeId).toBe(challengeId);
          return Response.json(
            {
              ...input,
              id: crypto.randomUUID(),
              title: "登録済みの作品",
              ogpImageUrl: null,
              createdAt: new Date(FIXED_NOW_MS).toISOString(),
              updatedAt: new Date(FIXED_NOW_MS).toISOString(),
              prompt: { theme: "猫", format: "日記", rule: "音が鳴る", level: "easy" },
              completedExistingPost: true,
            },
            { status: 201, headers: replay ? { "Idempotency-Replayed": "true" } : {} },
          );
        }),
      );
      expect(await res.json()).toMatchObject({
        type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
        data: { flags: EPHEMERAL_FLAG },
      });
      await flush();
      expect(editOriginalResponse).toHaveBeenCalledExactlyOnceWith(
        TEST_CLIENT_ID,
        TEST_INTERACTION_TOKEN,
        "🎉 既存の作品でお題への挑戦を完了しました！ `/gacha` で次のお題を引けます。",
      );
      expect(sendPublicFollowUp).not.toHaveBeenCalled();
    },
  );

  describe("3. /register モーダル仕様と入力バリデーション", () => {
    it("/register で公開状態を選び、コメント付きの個人・チーム作品をそれぞれ1回の送信で登録する", async () => {
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: {
          editOriginalResponse: vi.fn(),
          sendPublicFollowUp: vi.fn(),
          getOriginalContent: vi.fn().mockResolvedValue(""),
        },
      });
      const submit = buildModalSubmitPayload();
      const env = makeEnv(async () =>
        Response.json({ active: null, history: [], completedPostId: null }),
      );
      const opened = await postSigned(
        app,
        JSON.stringify({
          ...submit,
          type: INTERACTION_TYPE.APPLICATION_COMMAND,
          data: { type: 1, name: REGISTER_COMMAND_NAME },
        }),
        env,
      );
      const chooser = await opened.res.json();
      expect(chooser).toMatchObject({ type: 4, data: { flags: EPHEMERAL_FLAG } });
      const buttons = chooser.data.components[0].components as Array<{
        label: string;
        custom_id: string;
      }>;
      expect(buttons.map(({ label }) => label)).toEqual(["開発中", "公開済み"]);
      const forms = await Promise.all(
        buttons.map(async (button) => {
          const openedModal = await postSigned(
            app,
            JSON.stringify({
              ...submit,
              type: INTERACTION_TYPE.MESSAGE_COMPONENT,
              data: { custom_id: button.custom_id, component_type: DISCORD_COMPONENT_TYPE.BUTTON },
            }),
            env,
          );
          const modal = await openedModal.res.json();
          expect(modal.type).toBe(INTERACTION_RESPONSE_TYPE.MODAL);
          expect(
            modal.data.components.map(
              (row: { component: { custom_id: string } }) => row.component.custom_id,
            ),
          ).toEqual(["title", "url", "team", "members", "comment"]);
          expect(modal.data.components[2].component).toMatchObject({ required: false, style: 1 });
          expect(modal.data.components[3].component).toMatchObject({ required: false, style: 2 });
          expect(modal.data.components[4].component).toMatchObject({ required: false, style: 2 });
          return modal.data.custom_id as string;
        }),
      );
      const textField = (custom_id: string, value: string) => ({
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: { type: DISCORD_COMPONENT_TYPE.TEXT_INPUT, custom_id, value },
      });
      const form = (
        team: string,
        members: string,
        status = "",
        comment = "チームで作りました",
      ) => ({
        ...submit,
        data: {
          ...submit.data,
          custom_id: forms[status === "published" ? 1 : 0]!,
          components: [
            ...submit.data.components.filter((c) =>
              ["title", "url"].includes(c.component.custom_id),
            ),
            textField("team", team),
            textField("members", members),
            textField("comment", comment),
          ],
        },
      });
      for (const [name, members, status] of [
        ["", "", ""],
        ["Loop", "", "published"],
        ["Loop", " アオ \r\n\r\nミドリ", "published"],
      ] as const) {
        const backend = vi.fn(async (_: RequestInfo | URL, _init?: RequestInit) =>
          Response.json({ error: { code: "CONFLICT", message: "duplicate" } }, { status: 409 }),
        );
        const env = makeEnv(backend);
        env.REGISTER_DRAFTS = { idFromName: vi.fn(), get: vi.fn() };
        const result = await postSigned(app, JSON.stringify(form(name, members, status)), env);
        await result.flush();
        expect(backend).toHaveBeenCalledOnce();
        expect(env.REGISTER_DRAFTS.idFromName).not.toHaveBeenCalled();
        const body = JSON.parse(String(backend.mock.calls[0]?.[1]?.body));
        expect(body.status).toBe(status || "wip");
        expect(body.comment).toBe("チームで作りました");
        expect(body.tags).toEqual([]);
        if (!name) expect(body).not.toHaveProperty("team");
        else expect(body.team).toEqual({ name, members: members ? ["アオ", "ミドリ"] : [] });
        expect(await result.res.json()).toMatchObject({ type: 5, data: { flags: EPHEMERAL_FLAG } });
      }
      const base = form("Loop", "アオ");
      const backend = vi.fn();
      for (const submission of [
        form("", "アオ"),
        form("Loop", "@everyone"),
        form("Loop", "<@123456>"),
        form("Loop", "x\n".repeat(11)),
        form("Loop", "", "", "文".repeat(501)),
        { ...base, member: { ...base.member, user: { id: "888888888888888888" } } },
        {
          ...base,
          data: {
            ...base.data,
            custom_id: base.data.custom_id.replace(/:[^:]+$/, ":" + FIXED_NOW_MS.toString(36)),
          },
        },
      ]) {
        const bad = await postSigned(app, JSON.stringify(submission), makeEnv(backend));
        expect(await bad.res.json()).toMatchObject({ type: 4, data: { flags: EPHEMERAL_FLAG } });
      }
      expect(backend).not.toHaveBeenCalled();
    });

    it("チーム名をURL直下に置き、＋でモーダルを開き、確定時だけ一度登録する", async () => {
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: {
          editOriginalResponse: vi.fn(),
          sendPublicFollowUp: vi.fn(),
          getOriginalContent: vi.fn().mockResolvedValue(""),
        },
      });
      const objects = new Map<string, RegisterDraft>();
      const writes: unknown[] = [];
      const env = makeEnv(async (input, init) => {
        if (new URL(String(input)).pathname === "/api/internal/activity/gacha")
          return Response.json({ active: null, history: [], completedPostId: null });
        writes.push(JSON.parse(String(init?.body)));
        return Response.json(
          { error: { code: "CONFLICT", message: "duplicate" } },
          { status: 409 },
        );
      });
      env.REGISTER_DRAFTS = {
        idFromName: (name) => name,
        get: (value) => {
          const id = String(value);
          if (!objects.has(id)) {
            const storage = new Map<string, unknown>();
            let prior: Promise<unknown> = Promise.resolve();
            objects.set(
              id,
              new RegisterDraft({
                storage: {
                  get: async <T>(key: string) => storage.get(key) as T | undefined,
                  put: async (key, data) => {
                    storage.set(key, structuredClone(data));
                  },
                  setAlarm: async () => {},
                  deleteAll: async () => storage.clear(),
                },
                blockConcurrencyWhile: (f) => {
                  const next = prior.then(f);
                  prior = next.catch(() => {});
                  return next;
                },
              }),
            );
          }
          return { fetch: (url, init) => objects.get(id)!.fetch(new Request(url, init)) };
        },
      };
      const submit = buildModalSubmitPayload();
      const send = (obj: unknown) => postSigned(app, JSON.stringify(obj), env);
      const click = (custom_id: string, actor = TEST_USER_ID) =>
        send({
          ...submit,
          type: INTERACTION_TYPE.MESSAGE_COMPONENT,
          member: { ...submit.member, user: { id: actor } },
          data: { custom_id, component_type: DISCORD_COMPONENT_TYPE.BUTTON },
        });
      // Accept the previous modal already opened before the rollout.
      const oldId = "reg-inline:p:" + TEST_USER_ID + ":-:" + (FIXED_NOW_MS + 2000).toString(36);
      const field = (custom_id: string, value: string) => ({
        type: DISCORD_COMPONENT_TYPE.LABEL,
        component: { custom_id, value, type: DISCORD_COMPONENT_TYPE.TEXT_INPUT },
      });
      const initial = await send({
        ...submit,
        data: {
          ...submit.data,
          custom_id: oldId,
          components: [...submit.data.components, field("team", "試験チーム")],
        },
      });
      const panel = await initial.res.json();
      expect(panel).toMatchObject({ type: 4, data: { flags: EPHEMERAL_FLAG } });
      const row = (reply: typeof panel) => reply.data.components[0].components;
      const addId = row(panel)[0].custom_id as string;
      expect(row(panel)[0].label).toContain("＋");
      expect((await (await click(addId, "888888888888888888")).res.json()).type).toBe(4);
      const add = await (await click(addId)).res.json();
      expect(add).toMatchObject({ type: 9, data: { title: "チームメンバーを追加" } });
      const addedPayload = {
        ...submit,
        data: {
          ...submit.data,
          custom_id: add.data.custom_id,
          components: [field("member-name", "アオ")],
        },
      };
      const next = await (await send(addedPayload)).res.json();
      expect(next.data.content).toContain("・アオ");
      expect(writes).toHaveLength(0);
      const stale = await (await send(addedPayload)).res.json();
      expect(stale.data.content).toContain("更新済み");
      const again = await (await click(row(next)[0].custom_id)).res.json();
      const final = await (
        await send({
          ...addedPayload,
          data: {
            ...addedPayload.data,
            custom_id: again.data.custom_id,
            components: [field("member-name", "ミドリ")],
          },
        })
      ).res.json();
      expect(final.data.content).toContain("・ミドリ");
      const finalButton = row(final)[2].custom_id as string;
      const confirms = await Promise.all([click(finalButton), click(finalButton)]);
      await Promise.all(confirms.map((r) => r.flush()));
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        status: "published",
        team: { name: "試験チーム", members: ["アオ", "ミドリ"] },
      });
      expect(
        (await Promise.all(confirms.map((r) => r.res.json()))).map((r) => r.type).sort(),
      ).toEqual([4, 5]);
    });

    it("挑戦中に公開・完了を選んだ場合だけ POST に挑戦 ID を渡す", async () => {
      const submit = buildModalSubmitPayload();
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: {
          editOriginalResponse: vi.fn(),
          sendPublicFollowUp: vi.fn(),
          getOriginalContent: vi.fn().mockResolvedValue(""),
        },
      });
      const active = {
        id: crypto.randomUUID(),
        theme: "天気",
        format: "ゲーム",
        rule: "音が鳴る",
        level: "easy",
        startedAt: new Date(FIXED_NOW_MS).toISOString(),
        endsAt: null,
      };
      const backend = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(new URL(String(input)).pathname).toBe("/api/internal/activity/gacha");
        expect(new Headers(init?.headers).get("X-Internal-Secret")).toBe(TEST_INTERNAL_SECRET);
        expect(JSON.parse(String(init?.body))).toEqual({ discordId: TEST_USER_ID });
        return Response.json({ active, history: [], completedPostId: null });
      });
      const slash = {
        ...submit,
        type: INTERACTION_TYPE.APPLICATION_COMMAND,
        data: { name: "register", type: 1 },
      };
      const opened = await postSigned(app, JSON.stringify(slash), makeEnv(backend));
      const chooser = await opened.res.json();
      expect(chooser.type).toBe(4);
      expect(chooser.data.content).toContain("天気 × ゲーム × 音が鳴る");
      const buttons = chooser.data.components[0].components as Array<{
        label: string;
        custom_id: string;
      }>;
      expect(buttons.map((button) => button.label)).toEqual([
        "お題の作品として公開・挑戦完了",
        "お題なし・開発中",
        "お題なし・公開済み",
      ]);
      for (const [idx, mode] of ["challenge", "wip", "published"].entries()) {
        const click = await postSigned(
          app,
          JSON.stringify({
            ...submit,
            type: INTERACTION_TYPE.MESSAGE_COMPONENT,
            data: {
              custom_id: buttons[idx]!.custom_id,
              component_type: DISCORD_COMPONENT_TYPE.BUTTON,
            },
          }),
          makeEnv(backend),
        );
        const modal = await click.res.json();
        expect(modal.type).toBe(9);
        expect(modal.data.custom_id.length).toBeLessThanOrEqual(100);
        const write = vi.fn(async (_: RequestInfo | URL, _init?: RequestInit) =>
          Response.json({ error: { code: "CONFLICT", message: "duplicate" } }, { status: 409 }),
        );
        const result = await postSigned(
          app,
          JSON.stringify({
            ...submit,
            data: {
              ...submit.data,
              custom_id: modal.data.custom_id,
              components: submit.data.components.map((comp) =>
                comp.component.custom_id === "status"
                  ? { ...comp, component: { ...comp.component, values: [mode] } }
                  : comp,
              ),
            },
          }),
          makeEnv(write),
        );
        await result.flush();
        expect(write).toHaveBeenCalledOnce();
        const body = JSON.parse(String(write.mock.calls[0]?.[1]?.body));
        expect(body.status).toBe(mode === "challenge" ? "published" : mode);
        if (mode === "challenge") expect(body.challengeId).toBe(active.id);
        else expect(body).not.toHaveProperty("challengeId");
        expect(await result.res.json()).toMatchObject({ type: 5, data: { flags: EPHEMERAL_FLAG } });
      }
      expect(backend).toHaveBeenCalledTimes(2);
    });

    it("挑戦の照会が失敗しても、お題なしならフォームを開いて登録できる", async () => {
      const app = createBotApp({
        nowMs: () => FIXED_NOW_MS,
        discordRestClient: {
          editOriginalResponse: vi.fn(),
          sendPublicFollowUp: vi.fn(),
          getOriginalContent: vi.fn().mockResolvedValue(""),
        },
      });
      const submit = buildModalSubmitPayload();
      const offline = vi.fn(async () => new Response(null, { status: 503 }));
      const env = makeEnv(offline);
      const send = (payload: unknown) => postSigned(app, JSON.stringify(payload), env);
      const slash = {
        ...submit,
        type: INTERACTION_TYPE.APPLICATION_COMMAND,
        data: { name: "register", type: 1 },
      };
      const chooser = await (await send(slash)).res.json();
      expect(chooser).toMatchObject({
        type: 4,
        data: { flags: EPHEMERAL_FLAG, content: expect.stringContaining("お題なしで登録できます") },
      });
      const buttons = chooser.data.components[0].components;
      expect(buttons.map((b: { label: string }) => b.label)).toEqual(["開発中", "公開済み"]);
      const click = (custom_id: string) =>
        send({
          ...submit,
          type: INTERACTION_TYPE.MESSAGE_COMPONENT,
          data: { custom_id, component_type: DISCORD_COMPONENT_TYPE.BUTTON },
        });
      const modal = await (await click(buttons[1].custom_id)).res.json();
      expect(modal.type).toBe(9);
      expect(offline).toHaveBeenCalledOnce();
      // A prior "complete challenge" choice must still fail closed when the state is unknown.
      const completionId =
        "reg-status:c:" +
        TEST_USER_ID +
        ":" +
        crypto.randomUUID() +
        ":" +
        (FIXED_NOW_MS + 2_000).toString(36);
      expect(await (await click(completionId)).res.json()).toMatchObject({
        type: 4,
        data: { content: expect.stringContaining("挑戦状況を確認できません") },
      });
      const write = vi.fn(async (_: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ error: { code: "CONFLICT", message: "duplicate" } }, { status: 409 }),
      );
      const result = await postSigned(
        app,
        JSON.stringify({
          ...submit,
          data: { ...submit.data, custom_id: modal.data.custom_id },
        }),
        makeEnv(write),
      );
      await result.flush();
      expect(write).toHaveBeenCalledOnce();
      const body = JSON.parse(String(write.mock.calls[0]?.[1]?.body));
      expect(body.status).toBe("published");
      expect(body).not.toHaveProperty("challengeId");
    });

    it("他人・別アプリ・別チャンネル・期限切れを拒否し、途中で変わったお題を開かない", async () => {
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const submit = buildModalSubmitPayload();
      const challengeId = crypto.randomUUID();
      const component = {
        ...submit,
        type: INTERACTION_TYPE.MESSAGE_COMPONENT,
        data: {
          custom_id:
            "register-choice:complete:" +
            TEST_USER_ID +
            ":" +
            challengeId +
            ":" +
            (FIXED_NOW_MS + 2000).toString(36),
          component_type: DISCORD_COMPONENT_TYPE.BUTTON,
        },
      };
      const untouched = vi.fn();
      const expired = {
        ...component.data,
        custom_id: component.data.custom_id.replace(/:[^:]+$/, ":" + FIXED_NOW_MS.toString(36)),
      };
      for (const payload of [
        { ...component, member: { roles: [TEST_ROLE_ID], user: { id: "888888888888888888" } } },
        { ...component, application_id: "888888888888888888" },
        { ...component, channel_id: "888888888888888888" },
        { ...component, data: expired },
      ]) {
        const response = await postSigned(app, JSON.stringify(payload), makeEnv(untouched));
        expect(await response.res.json()).toMatchObject({
          type: 4,
          data: { flags: EPHEMERAL_FLAG },
        });
      }
      expect(untouched).not.toHaveBeenCalled();
      const newest = {
        id: crypto.randomUUID(),
        theme: "猫",
        format: "ゲーム",
        rule: "音が鳴る",
        level: "easy",
        startedAt: new Date(FIXED_NOW_MS).toISOString(),
        endsAt: null,
      };
      for (const active of [null, newest]) {
        const response = await postSigned(
          app,
          JSON.stringify(component),
          makeEnv(async () => Response.json({ active, history: [], completedPostId: null })),
        );
        expect(await response.res.json()).toMatchObject({
          type: 4,
          data: { content: expect.stringContaining("/register"), flags: EPHEMERAL_FLAG },
        });
      }
      const response = await postSigned(
        app,
        JSON.stringify(component),
        makeEnv(async () => new Response(null, { status: 503 })),
      );
      expect(await response.res.json()).toMatchObject({
        type: 4,
        data: { flags: EPHEMERAL_FLAG, content: expect.stringContaining("確認できませんでした") },
      });
    });

    it.each([null, "y", "n"] as const)(
      "チーム登録で確認メッセージの署名と表示名を保持 (%s)",
      async (mode) => {
        const submit = buildModalSubmitPayload();
        const app = createBotApp({
          nowMs: () => FIXED_NOW_MS,
          discordRestClient: {
            editOriginalResponse: vi.fn(),
            sendPublicFollowUp: vi.fn(),
            getOriginalContent: vi.fn().mockResolvedValue(""),
          },
        });
        const challenge = mode
          ? {
              id: crypto.randomUUID(),
              theme: "猫",
              format: "ゲーム",
              rule: "音が鳴る",
              level: "easy",
              startedAt: new Date(FIXED_NOW_MS).toISOString(),
              endsAt: null,
            }
          : null;
        const read = vi.fn(async () =>
          Response.json({ active: challenge, history: [], completedPostId: null }),
        );
        const slash = {
          ...submit,
          type: INTERACTION_TYPE.APPLICATION_COMMAND,
          data: {
            name: "register",
            type: 1,
            options: [
              { name: "team", value: "  Loop *Lab*  ", type: 3 },
              { name: "members", value: "  星 、 A_B, 星  ", type: 3 },
            ],
          },
        };
        const panel = await postSigned(app, JSON.stringify(slash), makeEnv(read));
        const { type, data } = (await panel.res.json()) as {
          type: number;
          data: {
            content: string;
            flags: number;
            allowed_mentions: object;
            components: Array<{ components: Array<{ label: string; custom_id: string }> }>;
            embeds: Array<{ fields: Array<{ name: string; value: string }> }>;
          };
        };
        expect(type).toBe(4);
        expect(data.flags).toBe(EPHEMERAL_FLAG);
        expect(data.allowed_mentions).toEqual({ parse: [] });
        expect(data.content).toContain("掲載許可");
        if (mode) expect(data.content).toContain("猫 × ゲーム × 音が鳴る");
        const buttons = data.components[0]!.components;
        expect(buttons).toHaveLength(mode ? 2 : 1);
        const button = buttons[mode === "n" ? 1 : 0]!;
        expect(button.custom_id).not.toContain("Loop");
        const message = {
          id: "911111111111111111",
          channel_id: TEST_CHANNEL_ID,
          flags: data.flags,
          author: { id: TEST_CLIENT_ID, bot: true },
          embeds: data.embeds,
          components: data.components,
          interaction_metadata: { type: 2, user: { id: TEST_USER_ID } },
        };
        const component = {
          ...submit,
          message,
          type: INTERACTION_TYPE.MESSAGE_COMPONENT,
          data: { custom_id: button.custom_id, component_type: DISCORD_COMPONENT_TYPE.BUTTON },
        };
        const noWrite = vi.fn();
        const altered = structuredClone(message);
        altered.embeds[0]!.fields[0]!.value = "Different name";
        const otherUser = {
          ...component,
          member: { roles: [TEST_ROLE_ID], user: { id: "899999999999999999" } },
        };
        for (const invalid of [
          { ...component, message: undefined },
          { ...component, message: { ...message, flags: 0 } },
          { ...component, message: { ...message, author: { id: TEST_USER_ID, bot: true } } },
          { ...component, message: altered },
          { ...otherUser, message: { ...message, interaction_metadata: undefined } }, // HMAC also binds actor
        ]) {
          const bad = await postSigned(app, JSON.stringify(invalid), makeEnv(noWrite));
          expect(await bad.res.json()).toMatchObject({ type: 4, data: { flags: 64 } });
        }
        expect(noWrite).not.toHaveBeenCalled();
        const wrongChallenge = await postSigned(
          app,
          JSON.stringify(component),
          makeEnv(async () =>
            Response.json({
              active: {
                id: crypto.randomUUID(),
                theme: "猫",
                format: "ゲーム",
                rule: "音が鳴る",
                level: "easy",
                startedAt: new Date(FIXED_NOW_MS).toISOString(),
                endsAt: null,
              },
              history: [],
              completedPostId: null,
            }),
          ),
        );
        expect(await wrongChallenge.res.json()).toMatchObject({
          type: 4,
          data: { content: expect.stringContaining("/register") },
        });
        const clicked = await postSigned(app, JSON.stringify(component), makeEnv(read));
        const clickedBody = (await clicked.res.json()) as {
          type: number;
          data: { custom_id: string; components: unknown[] };
        };
        expect(clickedBody.type).toBe(9);
        expect(clickedBody.data.components).toHaveLength(5);
        expect(clickedBody.data.custom_id).not.toContain("Loop");
        expect(clickedBody.data.custom_id.length).toBeLessThanOrEqual(100);
        const modal = {
          ...submit,
          message,
          data: { ...submit.data, custom_id: clickedBody.data.custom_id },
        };
        for (const invalid of [
          { ...modal, message: undefined },
          { ...modal, message: { ...message, id: "922222222222222222" } },
          { ...modal, message: altered },
        ]) {
          const bad = await postSigned(app, JSON.stringify(invalid), makeEnv(noWrite));
          expect(await bad.res.json()).toMatchObject({ type: 4 });
        }
        expect(noWrite).not.toHaveBeenCalled();
        const write = vi.fn(async (_: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body));
          expect(body.team).toEqual({ name: "Loop *Lab*", members: ["星", "A_B"] });
          expect(body.authorDiscordId).toBe(TEST_USER_ID);
          expect(body.challengeId).toBe(mode === "y" ? challenge?.id : undefined);
          return Response.json(
            { error: { code: "DUPLICATE_POST_URL", message: "duplicate" } },
            { status: 409 },
          );
        });
        const submitted = await postSigned(app, JSON.stringify(modal), makeEnv(write));
        await submitted.flush();
        expect(await submitted.res.json()).toMatchObject({ type: 5, data: { flags: 64 } });
        expect(write).toHaveBeenCalledOnce();
      },
    );

    it("チーム名無しのメンバー・メンション・上限超過を状態確認前に拒否し、名前無しチームは許可する", async () => {
      const submit = buildModalSubmitPayload();
      const app = createBotApp({ nowMs: () => FIXED_NOW_MS });
      const backend = vi.fn(async () =>
        Response.json({ active: null, history: [], completedPostId: null }),
      );
      const team = { name: "team", value: "チーム", type: 3 };
      for (const options of [
        [{ name: "members", value: "A", type: 3 }],
        [team, { name: "members", value: "<@555555555555555555>", type: 3 }],
        [team, { name: "members", value: "@everyone", type: 3 }],
        [{ ...team, value: "a".repeat(51) }],
        [
          team,
          { name: "members", value: Array.from({ length: 11 }, (_, i) => i).join(","), type: 3 },
        ],
      ]) {
        const slash = { ...submit, type: 2, data: { name: "register", type: 1, options } };
        const result = await postSigned(app, JSON.stringify(slash), makeEnv(backend));
        expect(await result.res.json()).toMatchObject({
          type: 4,
          data: { content: expect.stringContaining("50文字") },
        });
      }
      expect(backend).not.toHaveBeenCalled();
      const slash = { ...submit, type: 2, data: { name: "register", type: 1, options: [team] } };
      const result = await postSigned(app, JSON.stringify(slash), makeEnv(backend));
      expect(await result.res.json()).toMatchObject({
        type: 4,
        data: { embeds: [{ fields: [{ name: "チーム名", value: "チーム" }] }] },
      });
      expect(backend).toHaveBeenCalledOnce();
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
    it.each([
      ["DUPLICATE_POST_URL", DUPLICATE_POST_URL_MESSAGE],
      ["CHALLENGE_POST_NOT_PUBLISHED", CHALLENGE_POST_NOT_PUBLISHED_MESSAGE],
      ["CONFLICT", UNKNOWN_REGISTRATION_MESSAGE],
    ])(
      "409 %s は本人への案内だけを返し、公開通知やBackend本文の転送をしない",
      async (code, content) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const getOriginalContent = vi.fn().mockResolvedValue("");
        const editOriginalResponse = vi.fn().mockResolvedValue(undefined);
        const sendPublicFollowUp = vi.fn().mockResolvedValue(undefined);
        const app = createBotApp({
          nowMs: () => FIXED_NOW_MS,
          discordRestClient: { getOriginalContent, editOriginalResponse, sendPublicFollowUp },
        });
        const backendFetch = vi
          .fn<ServiceBindingFetcher["fetch"]>()
          .mockResolvedValue(
            Response.json(
              { error: { code, message: "must not expose Backend error details" } },
              { status: 409 },
            ),
          );
        const { res, flush } = await postSigned(
          app,
          JSON.stringify(buildModalSubmitPayload()),
          makeEnv(backendFetch),
        );

        expect(await res.json()).toEqual({
          type: INTERACTION_RESPONSE_TYPE.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
          data: { flags: EPHEMERAL_FLAG },
        });
        await flush();
        expect(backendFetch).toHaveBeenCalledTimes(1);
        expect(editOriginalResponse).toHaveBeenCalledExactlyOnceWith(
          TEST_CLIENT_ID,
          TEST_INTERACTION_TOKEN,
          content,
        );
        expect(sendPublicFollowUp).not.toHaveBeenCalled();
      },
    );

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

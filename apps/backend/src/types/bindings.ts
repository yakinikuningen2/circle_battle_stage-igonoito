import type { PostDiffEvent } from "@logeek/shared";

/**
 * Cloudflare Hyperdrive バインディングの構造的部分型。
 * `@types/node` と `@cloudflare/workers-types` のグローバル型衝突を避けつつ、
 * Cloudflare Workers の `Hyperdrive` 実バインディングおよびテスト用スタブと完全互換とする。
 */
export interface HyperdriveBinding {
  readonly connectionString: string;
}

export interface BroadcastDeliveryResult {
  eventId: string;
  delivered: number;
  failed: number;
  totalSockets: number;
}

export interface PostBroadcastHubStub {
  fetch(request: Request): Promise<Response>;
  broadcastPostEvent(event: PostDiffEvent): Promise<BroadcastDeliveryResult>;
}

export interface DurableObjectIdLike {
  toString(): string;
}

export interface PostBroadcastHubNamespace {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): PostBroadcastHubStub;
}

export interface WebGachaBindings {
  LOG_WEB_ORIGIN?: string;
  LOG_GACHA_SECRET?: string;
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_BOT_TOKEN?: string;
  DISCORD_GUILD_ID?: string;
  DISCORD_ALLOWED_CHANNEL_ID?: string;
  DISCORD_ALLOWED_ROLE_ID?: string;
}

export interface BackendBindings extends WebGachaBindings {
  CORS_ORIGIN?: string;
  INTERNAL_API_SECRET?: string;
  GITHUB_TOKEN?: string;
  HYPERDRIVE?: HyperdriveBinding;
  POST_BROADCAST_HUB?: PostBroadcastHubNamespace;
}

export interface BackendAppEnv {
  Bindings: BackendBindings;
}

/**
 * 実行環境ごとの設定値取得境界。
 * - Workers: `c.env` のみを参照し、`process.env` へは意図せずフォールバックしない
 * - Node.js: 明示 env 優先、未指定時は既存通り `process.env` を参照する
 */
export interface RuntimeEnvReader {
  getWebGacha?: (env: BackendBindings | undefined) => WebGachaBindings | undefined;
  getCorsOrigin: (env: BackendBindings | undefined) => string | undefined;
  getInternalApiSecret: (env: BackendBindings | undefined) => string | undefined;
  getGithubToken?: (env: BackendBindings | undefined) => string | undefined;
}

export const workerRuntimeEnvReader: RuntimeEnvReader = {
  getWebGacha: (env) => env,
  getCorsOrigin: (env) => env?.CORS_ORIGIN,
  getInternalApiSecret: (env) => env?.INTERNAL_API_SECRET,
  getGithubToken: (env) => env?.GITHUB_TOKEN,
};

export const nodeRuntimeEnvReader: RuntimeEnvReader = {
  getWebGacha: (env) => ({
    LOG_WEB_ORIGIN: env?.LOG_WEB_ORIGIN ?? process.env.LOG_WEB_ORIGIN,
    LOG_GACHA_SECRET: env?.LOG_GACHA_SECRET ?? process.env.LOG_GACHA_SECRET,
    DISCORD_CLIENT_ID: env?.DISCORD_CLIENT_ID ?? process.env.DISCORD_CLIENT_ID,
    DISCORD_CLIENT_SECRET: env?.DISCORD_CLIENT_SECRET ?? process.env.DISCORD_CLIENT_SECRET,
    DISCORD_BOT_TOKEN: env?.DISCORD_BOT_TOKEN ?? process.env.DISCORD_BOT_TOKEN,
    DISCORD_GUILD_ID: env?.DISCORD_GUILD_ID ?? process.env.DISCORD_GUILD_ID,
    DISCORD_ALLOWED_CHANNEL_ID:
      env?.DISCORD_ALLOWED_CHANNEL_ID ?? process.env.DISCORD_ALLOWED_CHANNEL_ID,
    DISCORD_ALLOWED_ROLE_ID: env?.DISCORD_ALLOWED_ROLE_ID ?? process.env.DISCORD_ALLOWED_ROLE_ID,
  }),
  getCorsOrigin: (env) => env?.CORS_ORIGIN ?? process.env.CORS_ORIGIN,
  getInternalApiSecret: (env) => env?.INTERNAL_API_SECRET ?? process.env.INTERNAL_API_SECRET,
  getGithubToken: (env) => env?.GITHUB_TOKEN ?? process.env.GITHUB_TOKEN,
};

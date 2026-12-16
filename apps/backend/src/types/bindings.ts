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

export interface BackendBindings {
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
  getCorsOrigin: (env: BackendBindings | undefined) => string | undefined;
  getInternalApiSecret: (env: BackendBindings | undefined) => string | undefined;
  getGithubToken?: (env: BackendBindings | undefined) => string | undefined;
}

export const workerRuntimeEnvReader: RuntimeEnvReader = {
  getCorsOrigin: (env) => env?.CORS_ORIGIN,
  getInternalApiSecret: (env) => env?.INTERNAL_API_SECRET,
  getGithubToken: (env) => env?.GITHUB_TOKEN,
};

export const nodeRuntimeEnvReader: RuntimeEnvReader = {
  getCorsOrigin: (env) => env?.CORS_ORIGIN ?? process.env.CORS_ORIGIN,
  getInternalApiSecret: (env) => env?.INTERNAL_API_SECRET ?? process.env.INTERNAL_API_SECRET,
  getGithubToken: (env) => env?.GITHUB_TOKEN ?? process.env.GITHUB_TOKEN,
};

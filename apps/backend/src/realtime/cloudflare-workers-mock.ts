/**
 * Node.js 上の Vitest で `cloudflare:workers` を解決するためのテスト用スタブ。
 * 本番 Cloudflare Workers / Wrangler ビルドでは使用されない。
 */
export class DurableObject<Env = Record<string, unknown>> {
  protected readonly ctx: unknown;
  protected readonly env: Env;

  constructor(ctx: unknown, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}

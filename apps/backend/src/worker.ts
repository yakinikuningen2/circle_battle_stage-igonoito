import { createApp, type AppDependencies } from "./app";
import { resolveHyperdriveDbRunner, type HyperdriveDbOptions } from "./db/hyperdrive";
import { workerRuntimeEnvReader } from "./types/bindings";

export { PostBroadcastHub } from "./realtime/post-broadcast-hub";

export interface WorkerAppOptions {
  hyperdrive?: HyperdriveDbOptions;
  deps?: Pick<
    AppDependencies,
    "postReadService" | "graphService" | "postsWrite" | "events" | "resolveDbRunner"
  >;
}

/**
 * Cloudflare Workers 専用の Hono アプリを生成する。
 * - 環境変数 / Secrets は `c.env` のみを参照し、`process.env` へは意図せずフォールバックしない
 * - DB 接続は `c.env.HYPERDRIVE` 経由のリクエスト単位 pg.Client のみを使用し、
 *   Node.js の共有 Pool（getDb）へはフォールバックしない
 */
export const createWorkerApp = (options: WorkerAppOptions = {}) => {
  return createApp({
    ...options.deps,
    envReader: workerRuntimeEnvReader,
    resolveDbRunner:
      options.deps?.resolveDbRunner ??
      ((env) => resolveHyperdriveDbRunner(env, options.hyperdrive)),
  });
};

const workerApp = createWorkerApp();

export default workerApp;

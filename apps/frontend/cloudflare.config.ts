import { bindings, defineConfig, defineWorker } from "cf/config";

// PoC の既定値。共有 staging Worker は明示的な確認なく上書きしない。
export default defineConfig({
  worker: defineWorker({
    name: "logeek-frontend-poc",
    entrypoint: "vinext/server/fetch-handler",
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["global_fetch_strictly_public"],
    previewUrls: false,
    // The OAuth redirect lands here with a short-lived code and state in the query.
    observability: { redactQueryString: true },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    env: { ASSETS: bindings.assets() },
  }),
});

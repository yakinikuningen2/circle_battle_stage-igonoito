import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@logeek/shared": path.resolve(__dirname, "../../packages/shared/src/index.ts"),
      zod: path.resolve(__dirname, "./node_modules/zod"),
      hono: path.resolve(__dirname, "./node_modules/hono"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});

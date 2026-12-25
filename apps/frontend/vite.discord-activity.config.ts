import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL("./discord-activity/", import.meta.url)),
  // Relative chunks remain on the Discord URL-mapping origin.
  base: "./",
  plugins: [react()],
  build: { outDir: "dist" },
});

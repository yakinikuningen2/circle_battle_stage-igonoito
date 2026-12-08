import { serve } from "@hono/node-server";
import { app } from "./app";
import { loadEnvFileIfExists } from "./config/env";

loadEnvFileIfExists();

const port = Number(process.env.PORT ?? 8787);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Backend listening on http://localhost:${info.port}`);
});

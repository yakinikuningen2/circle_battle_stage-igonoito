# Discord Bot Worker

`src/index.ts` remains the Node.js Gateway entry. `src/worker.ts` handles HTTP interactions at `POST /interactions` and uses the `BACKEND` Service Binding in `wrangler.jsonc`.

For local development, copy `.dev.vars.example` to `.dev.vars` and set the public key, application ID, allowed guild/channel, optional role, and the backend's `INTERNAL_API_SECRET`. Do not put a Discord Bot Token in Worker variables. Run `pnpm --filter @logeek/bot dev:worker` and `pnpm --filter @logeek/bot build:worker` for a dry-run build. Configure the binding for the target backend environment before testing.

Register commands separately with `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, and `DISCORD_GUILD_ID` set in the invoking shell. Run `pnpm --filter @logeek/bot register:commands --worker` for the Worker (also the default); for the Node.js Gateway, use `--gateway` to register only the regular `/register` without the challenge option. Startup does not change commands. Each command is upserted individually without bulk replacement. The Gateway explicitly declines challenge actions if Worker commands remain visible. Use a test Discord application for verification.

Set `LOG_WEB_ORIGIN` on the HTTP Worker to the same public HTTPS origin as the corresponding LOG site (e.g. `https://log.example.com`, no paths, credentials, query, or fragment). After the normal signature and guild/channel/role checks, `/gacha` returns a private link to `/?gacha=1`; there is no Discord ID or login token in it. If the origin is missing or invalid, only the launch link is disabled. LOG verifies the visitor's own Discord account before registering a challenge. Only that confirmation can notify the channel, not opening the link or drawing. `/challenge` still shows history and allows retirement; buttons on older panels cannot start or redraw challenges. The optional `/gacha-activity` launcher is separate and is neither required nor registered by the usual Worker registration script.

The Worker accepts up to 256 KiB per interaction and returns HTTP 413 when the streamed body exceeds this limit.

The backend deduplicates the same interaction ID. On backend errors and replays, the Worker reads the original private reply before editing it. A replayed 201 can confirm a pending or unknown result without sending another public follow-up. A later error such as 503 preserves a completed reply, including a public notification failure. If the reply cannot be read, the Worker skips the edit and the reply may remain pending. Reading and editing are separate Discord requests, so concurrent edits can still race.

Public notifications are best effort and may be lost. A new interaction ID is a new request. Users should check the gallery when the registration result is unknown.

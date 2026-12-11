# Discord Bot Worker

`src/index.ts` remains the Node.js Gateway entry. `src/worker.ts` handles HTTP interactions at `POST /interactions` and uses the `BACKEND` Service Binding in `wrangler.jsonc`.

For local development, copy `.dev.vars.example` to `.dev.vars` and set the public key, application ID, allowed guild/channel, optional role, and the backend's `INTERNAL_API_SECRET`. Do not put a Discord Bot Token in Worker variables. Run `pnpm --filter @logeek/bot dev:worker` and `pnpm --filter @logeek/bot build:worker` for a dry-run build. Configure the binding for the target backend environment before testing.

Register the guild command separately with `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, and `DISCORD_GUILD_ID` set in the invoking shell, then run `pnpm --filter @logeek/bot register:commands`. The CLI sends a single-command POST: Discord creates `/register` or updates the existing command of the same name and type without replacing other guild commands. Use a test Discord application for verification. The existing Gateway startup continues to register commands as before.

The backend deduplicates the same interaction ID; replayed registrations do not send a public follow-up. Notifications are best effort and may be lost if processing stops after registration. A new interaction ID is a new request; users should check the gallery when the registration result is unknown.

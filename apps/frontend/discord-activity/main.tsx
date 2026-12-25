import { createRoot } from "react-dom/client";
import { DiscordGachaActivity } from "../src/components/web-gacha";
import { initializeDiscordActivity } from "../src/lib/discord-activity";

const root = document.getElementById("root");
if (root) createRoot(root).render(<DiscordGachaActivity />);

// The draw is deliberately local. No user scopes, account data or tokens are needed.
void initializeDiscordActivity({
  origin: window.location.origin,
  search: window.location.search,
  framed: window.parent !== window,
  loadSdk: () => import("@discord/embedded-app-sdk"),
});

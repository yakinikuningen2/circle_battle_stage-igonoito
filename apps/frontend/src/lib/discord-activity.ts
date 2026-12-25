type ActivityLaunch = { origin: string; search: string; framed: boolean };
type ActivitySdk = {
  DiscordSDK: new (
    clientId: string,
    config: { disableConsoleLogOverride: boolean },
  ) => { ready: () => Promise<void> };
};

export function getDiscordActivityClientId({
  origin,
  search,
  framed,
}: ActivityLaunch): string | null {
  // The Discord proxy origin identifies which public app this frame belongs to.
  // Never take an application ID from the query string or accept another host.
  if (!framed || !new URLSearchParams(search).get("frame_id")) return null;
  return /^https:\/\/([1-9][0-9]{16,19})\.discordsays\.com$/.exec(origin)?.[1] ?? null;
}

export async function initializeDiscordActivity(
  launch: ActivityLaunch & {
    loadSdk: () => Promise<ActivitySdk>;
  },
): Promise<void> {
  const clientId = getDiscordActivityClientId(launch);
  if (!clientId) return;
  try {
    const { DiscordSDK } = await launch.loadSdk();
    const sdk = new DiscordSDK(clientId, { disableConsoleLogOverride: true });
    await sdk.ready();
  } catch {
    // The drawing tool does not depend on the handshake; standalone use still works.
  }
}

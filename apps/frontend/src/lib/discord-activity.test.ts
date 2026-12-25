import { describe, expect, it, vi } from "vitest";
import { getDiscordActivityClientId, initializeDiscordActivity } from "./discord-activity";

const launch = {
  origin: "https://123456789012345678.discordsays.com",
  search: "?frame_id=abc&instance_id=example&platform=desktop",
  framed: true,
};

describe("Discord Activity frame", () => {
  it("gets only the official proxy's public application ID", () => {
    expect(getDiscordActivityClientId(launch)).toBe("123456789012345678");
    expect(
      getDiscordActivityClientId({
        ...launch,
        origin: "https://123456789012345678.discordsays.com.example.net",
      }),
    ).toBeNull();
    expect(getDiscordActivityClientId({ ...launch, search: "" })).toBeNull();
    expect(getDiscordActivityClientId({ ...launch, framed: false })).toBeNull();
  });

  it("waits for SDK READY without asking for user identity or OAuth scopes", async () => {
    const ready = vi.fn().mockResolvedValue(undefined);
    const DiscordSDK = vi.fn(function () {
      return { ready };
    });
    await initializeDiscordActivity({ ...launch, loadSdk: async () => ({ DiscordSDK }) });
    expect(DiscordSDK).toHaveBeenCalledWith("123456789012345678", {
      disableConsoleLogOverride: true,
    });
    expect(ready).toHaveBeenCalledOnce();
  });

  it("does not import the SDK for localhost and keeps running if the SDK fails", async () => {
    const loadSdk = vi.fn().mockRejectedValue(new Error("not available"));
    await initializeDiscordActivity({ ...launch, origin: "http://127.0.0.1:3219", loadSdk });
    expect(loadSdk).not.toHaveBeenCalled();
    await expect(initializeDiscordActivity({ ...launch, loadSdk })).resolves.toBeUndefined();
  });
});

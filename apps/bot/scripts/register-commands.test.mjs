import { describe, expect, it, vi } from "vitest";
import { registerCommand } from "./register-commands.mjs";

const env = { DISCORD_TOKEN: "test-secret", DISCORD_CLIENT_ID: "123", DISCORD_GUILD_ID: "456" };

describe("registerCommand", () => {
  it("upserts only the register command with POST", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ id: "789", name: "register", type: 1 }), { status: 200 }),
      );
    await expect(registerCommand(env, fetchFn)).resolves.toEqual({
      id: "789",
      name: "register",
      type: 1,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, options] = fetchFn.mock.calls[0];
    expect(url).toBe("https://discord.com/api/v10/applications/123/guilds/456/commands");
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual({
      name: "register",
      description: "作品をギャラリーに登録します",
      type: 1,
    });
  });
  it("rejects invalid configuration before a request", async () => {
    const fetchFn = vi.fn();
    await expect(
      registerCommand({ ...env, DISCORD_GUILD_ID: "invalid" }, fetchFn),
    ).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it("rejects errors and malformed responses", async () => {
    await expect(
      registerCommand(env, vi.fn().mockResolvedValue(new Response("secret", { status: 403 }))),
    ).rejects.toThrow("HTTP 403");
    await expect(
      registerCommand(env, vi.fn().mockResolvedValue(new Response("{}", { status: 200 }))),
    ).rejects.toThrow("Unexpected");
  });
});

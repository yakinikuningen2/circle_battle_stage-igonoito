import { describe, expect, it, vi } from "vitest";
import {
  EDIT_COMMAND,
  GACHA_COMMAND,
  GACHA_ACTIVITY_COMMAND,
  GATEWAY_REGISTER_COMMAND,
  CHALLENGE_COMMAND,
  PROFILE_COMMAND,
  REGISTER_COMMAND,
  registerCommand,
  registerCommands,
} from "./register-commands.mjs";

const env = { DISCORD_TOKEN: "test-secret", DISCORD_CLIENT_ID: "123", DISCORD_GUILD_ID: "456" };

describe("registerCommand / registerCommands", () => {
  it("upserts only the specified command with POST", async () => {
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
    expect(JSON.parse(options.body)).toEqual(REGISTER_COMMAND);
  });

  it("upserts guild commands individually with POST without bulk PUT replacement", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "789", name: "register", type: 1 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "790", name: "edit", type: 1 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "791", name: "profile", type: 1 }), { status: 200 }),
      )
      .mockResolvedValueOnce(Response.json({ id: "793", name: "gacha", type: 1 }))
      .mockResolvedValueOnce(Response.json({ id: "794", name: "challenge", type: 1 }));

    await expect(registerCommands(env, fetchFn)).resolves.toEqual([
      { id: "789", name: "register", type: 1 },
      { id: "790", name: "edit", type: 1 },
      { id: "791", name: "profile", type: 1 },
      { id: "793", name: "gacha", type: 1 },
      { id: "794", name: "challenge", type: 1 },
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(5);
    expect(fetchFn.mock.calls.every(([, opts]) => opts.method === "POST")).toBe(true);
    expect(fetchFn.mock.calls.slice(3).map(([, opts]) => JSON.parse(opts.body))).toEqual([
      GACHA_COMMAND,
      CHALLENGE_COMMAND,
    ]);
    expect(fetchFn.mock.calls[3][1].method).toBe("POST");
    expect(fetchFn.mock.calls[0][1].method).toBe("POST");
    expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual(REGISTER_COMMAND);
    expect(fetchFn.mock.calls[1][1].method).toBe("POST");
    expect(JSON.parse(fetchFn.mock.calls[1][1].body)).toEqual(EDIT_COMMAND);
    expect(fetchFn.mock.calls[2][1].method).toBe("POST");
    expect(JSON.parse(fetchFn.mock.calls[2][1].body)).toEqual(PROFILE_COMMAND);
  });

  it("registers only the regular register command in gateway mode", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(Response.json({ id: "789", name: "register", type: 1 }));
    await registerCommands(env, fetchFn, "gateway");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(payload).toEqual(GATEWAY_REGISTER_COMMAND);
    expect(payload).not.toHaveProperty("options");
  });

  it("registers only the opt-in guild Activity command, without touching standard commands", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(Response.json({ id: "790", name: "gacha-activity", type: 1 }));
    await registerCommands({ ...env, DISCORD_GACHA_ACTIVITY_ENABLED: "true" }, fetchFn, "activity");
    expect(fetchFn).toHaveBeenCalledOnce();
    const [url, options] = fetchFn.mock.calls[0];
    expect(url).toBe("https://discord.com/api/v10/applications/123/guilds/456/commands");
    expect(options.method).toBe("POST");
    expect(JSON.parse(options.body)).toEqual(GACHA_ACTIVITY_COMMAND);
  });

  it("does not register an Activity command unless explicitly enabled", async () => {
    const fetchFn = vi.fn();
    await expect(registerCommands(env, fetchFn, "activity")).rejects.toThrow(
      "DISCORD_GACHA_ACTIVITY_ENABLED",
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("rejects invalid configuration before a request", async () => {
    const fetchFn = vi.fn();
    await expect(
      registerCommands({ ...env, DISCORD_GUILD_ID: "invalid" }, fetchFn),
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

import { describe, expect, it, vi } from "vitest";
import { createDiscordInteractionRestClient } from "./discord-rest";

describe("public follow-up", () => {
  it("sends an empty allowed mentions parse list for mention-like text", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { status: 200 }));
    await createDiscordInteractionRestClient({ fetchFn }).sendPublicFollowUp(
      "123",
      "token",
      "@everyone test",
    );
    const init = fetchFn.mock.calls[0]?.[1];
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      content: "@everyone test",
      allowed_mentions: { parse: [] },
    });
  });
});

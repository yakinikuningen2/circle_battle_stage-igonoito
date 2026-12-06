import { describe, expect, it } from "vitest";
import { app } from "./app";

describe("GET /health", () => {
  it("200 と ok: true を返す", async () => {
    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

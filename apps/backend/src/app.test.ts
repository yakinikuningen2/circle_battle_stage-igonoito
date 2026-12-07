import { apiErrorResponseSchema } from "@logeek/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { app, createApp } from "./app";
import { AppError } from "./errors/app-error";
import { parseAllowedOrigins } from "./middleware/cors";

describe("GET /health", () => {
  it("200 と ok: true を返す", async () => {
    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("共通エラーハンドリング", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("存在しないルートに対して統一形式の 404 を返す", async () => {
    const res = await app.request("/not-found-endpoint");

    expect(res.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("AppError を指定ステータスと統一エラー形式で返す", async () => {
    const testApp = createApp();
    testApp.get("/test-app-error", () => {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "権限がありません",
      });
    });

    const res = await testApp.request("/test-app-error");

    expect(res.status).toBe(403);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error).toEqual({
      code: "FORBIDDEN",
      message: "権限がありません",
    });
  });

  it("ZodError を 400 BAD_REQUEST とフィールド詳細に変換する", async () => {
    const testApp = createApp();
    const schema = z.object({ title: z.string().min(1, "タイトルは必須です") });
    testApp.post("/test-zod", () => {
      schema.parse({ title: "" });
      return new Response("ok");
    });

    const res = await testApp.request("/test-zod", { method: "POST" });

    expect(res.status).toBe(400);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(body.error.details?.title).toEqual(["タイトルは必須です"]);
  });

  it("不正な JSON リクエスト時の SyntaxError を 400 BAD_REQUEST に変換する", async () => {
    const testApp = createApp();
    testApp.post("/test-json", async (c) => {
      await c.req.json();
      return c.json({ ok: true });
    });

    const res = await testApp.request("/test-json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{invalid-json",
    });

    expect(res.status).toBe(400);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("BAD_REQUEST");
  });

  it("予期しない例外時は内部メッセージを露出せず 500 を返す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testApp = createApp();
    const child = new Hono();
    child.get("/boom", () => {
      throw new Error("internal db password leak");
    });
    testApp.route("/test", child);

    const res = await testApp.request("/test/boom");

    expect(res.status).toBe(500);
    const rawText = await res.text();
    expect(rawText).not.toContain("internal db password leak");
    const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
  });
});

describe("CORS 設定", () => {
  const originalCorsOrigin = process.env.CORS_ORIGIN;

  afterEach(() => {
    if (originalCorsOrigin === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = originalCorsOrigin;
    }
  });

  it("カンマ区切りの CORS_ORIGIN をパースでき、末尾スラッシュを正規化する", () => {
    expect(parseAllowedOrigins("https://a.example.com/, https://b.example.com")).toEqual([
      "https://a.example.com",
      "https://b.example.com",
    ]);
    expect(parseAllowedOrigins(undefined)).toEqual(["http://localhost:3000"]);
  });

  it("許可されたオリジンには Access-Control-Allow-Origin を付与し、未許可オリジンには付与しない", async () => {
    process.env.CORS_ORIGIN = "https://gallery.example.com";

    const allowedRes = await app.request("/health", {
      headers: { Origin: "https://gallery.example.com" },
    });
    expect(allowedRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://gallery.example.com",
    );

    const disallowedRes = await app.request("/health", {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(disallowedRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

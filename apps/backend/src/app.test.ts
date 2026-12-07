import { apiErrorResponseSchema } from "@logeek/shared";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { app, createApp } from "./app";
import { AppError } from "./errors/app-error";
import { parseAllowedOrigins } from "./middleware/cors";
import { parseJsonBody } from "./utils/parse-json-body";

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

  it("4xx の AppError を指定ステータスと統一エラー形式で返す", async () => {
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

  it("500系の AppError では内部メッセージと details を返さず公開メッセージのみ返す", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const testApp = createApp();
    testApp.get("/test-app-500", () => {
      throw new AppError({
        statusCode: 503,
        code: "INTERNAL_SERVER_ERROR",
        message: "db secret connection string leaked",
        details: { db: ["postgres://user:secret@host/db"] },
      });
    });

    const res = await testApp.request("/test-app-500");

    expect(res.status).toBe(503);
    const rawText = await res.text();
    expect(rawText).not.toContain("db secret connection string leaked");
    expect(rawText).not.toContain("postgres://");
    const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
    expect(body.error).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      message: "サーバー内部でエラーが発生しました",
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("db secret connection string leaked");
  });

  it("500系の AppError では内部メッセージと details を返さず公開メッセージのみ返す", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const testApp = createApp();
    testApp.get("/test-app-500", () => {
      throw new AppError({
        statusCode: 503,
        code: "INTERNAL_SERVER_ERROR",
        message: "db secret connection string leaked",
        details: { db: ["postgres://user:secret@host/db"] },
      });
    });

    const res = await testApp.request("/test-app-500");

    expect(res.status).toBe(503);
    const rawText = await res.text();
    expect(rawText).not.toContain("db secret connection string leaked");
    expect(rawText).not.toContain("postgres://");
    const body = apiErrorResponseSchema.parse(JSON.parse(rawText));
    expect(body.error).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      message: "サーバー内部でエラーが発生しました",
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("db secret connection string leaked");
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

  it("parseJsonBody でリクエスト JSON が不正な場合は 400 BAD_REQUEST を返す", async () => {
    const testApp = createApp();
    testApp.post("/test-json", async (c) => {
      await parseJsonBody(c);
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

  it("サーバー内部で発生した SyntaxError は 500 INTERNAL_SERVER_ERROR として扱う", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testApp = createApp();
    testApp.get("/test-internal-syntax", () => {
      JSON.parse("{broken-external-payload");
      return new Response("ok");
    });

    const res = await testApp.request("/test-internal-syntax");

    expect(res.status).toBe(500);
    const body = apiErrorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
  });

  it("HTTPException で必要なレスポンスヘッダーを引き継ぎ、未定義の 4xx を CLIENT_ERROR にマップする", async () => {
    const testApp = createApp();
    testApp.get("/test-http-401", () => {
      throw new HTTPException(401, {
        message: "認証が必要です",
        res: new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer realm="logeek"' },
        }),
      });
    });
    testApp.get("/test-http-422", () => {
      throw new HTTPException(422, { message: "処理できない入力です" });
    });

    const res401 = await testApp.request("/test-http-401", {
      headers: { Origin: "http://localhost:3000" },
    });
    expect(res401.status).toBe(401);
    expect(res401.headers.get("WWW-Authenticate")).toBe('Bearer realm="logeek"');
    expect(res401.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:3000");
    const body401 = apiErrorResponseSchema.parse(await res401.json());
    expect(body401.error.code).toBe("UNAUTHORIZED");

    const res422 = await testApp.request("/test-http-422");
    expect(res422.status).toBe(422);
    const body422 = apiErrorResponseSchema.parse(await res422.json());
    expect(body422.error).toEqual({
      code: "CLIENT_ERROR",
      message: "処理できない入力です",
    });
  });

  it("HTTPException の元の CORS・Content-Encoding・503診断ヘッダーを遮断し、必要な標準ヘッダーのみ引き継ぐ", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testApp = createApp();
    testApp.get("/test-http-cors-gzip", () => {
      throw new HTTPException(401, {
        message: "認証が必要です",
        res: new Response("compressed-body", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer realm="logeek"',
            "Retry-After": "30",
            "Access-Control-Allow-Origin": "https://evil.example.com",
            "Content-Encoding": "gzip",
          },
        }),
      });
    });
    testApp.get("/test-http-503", () => {
      throw new HTTPException(503, {
        message: "internal upstream redis://secret failed",
        res: new Response(null, {
          status: 503,
          headers: {
            "Retry-After": "60",
            "X-Debug-Upstream": "postgres://secret@internal:5432",
            "Content-Encoding": "gzip",
          },
        }),
      });
    });

    const evilOriginRes = await testApp.request("/test-http-cors-gzip", {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(evilOriginRes.status).toBe(401);
    expect(evilOriginRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(evilOriginRes.headers.get("Content-Encoding")).toBeNull();
    expect(evilOriginRes.headers.get("WWW-Authenticate")).toBe('Bearer realm="logeek"');
    expect(evilOriginRes.headers.get("Retry-After")).toBe("30");
    expect(apiErrorResponseSchema.parse(await evilOriginRes.json()).error.code).toBe("UNAUTHORIZED");

    const res503 = await testApp.request("/test-http-503");
    expect(res503.status).toBe(503);
    expect(res503.headers.get("Retry-After")).toBe("60");
    expect(res503.headers.get("X-Debug-Upstream")).toBeNull();
    expect(res503.headers.get("Content-Encoding")).toBeNull();
    const raw503Text = await res503.text();
    expect(raw503Text).not.toContain("redis://secret");
    expect(apiErrorResponseSchema.parse(JSON.parse(raw503Text)).error).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      message: "サーバー内部でエラーが発生しました",
    });
  });

  it("HTTPException の元の CORS・Content-Encoding・503診断ヘッダーを遮断し、必要な標準ヘッダーのみ引き継ぐ", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const testApp = createApp();
    testApp.get("/test-http-cors-gzip", () => {
      throw new HTTPException(401, {
        message: "認証が必要です",
        res: new Response("compressed-body", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer realm="logeek"',
            "Retry-After": "30",
            "Access-Control-Allow-Origin": "https://evil.example.com",
            "Content-Encoding": "gzip",
          },
        }),
      });
    });
    testApp.get("/test-http-503", () => {
      throw new HTTPException(503, {
        message: "internal upstream redis://secret failed",
        res: new Response(null, {
          status: 503,
          headers: {
            "Retry-After": "60",
            "X-Debug-Upstream": "postgres://secret@internal:5432",
            "Content-Encoding": "gzip",
          },
        }),
      });
    });

    const evilOriginRes = await testApp.request("/test-http-cors-gzip", {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(evilOriginRes.status).toBe(401);
    expect(evilOriginRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(evilOriginRes.headers.get("Content-Encoding")).toBeNull();
    expect(evilOriginRes.headers.get("WWW-Authenticate")).toBe('Bearer realm="logeek"');
    expect(evilOriginRes.headers.get("Retry-After")).toBe("30");
    expect(apiErrorResponseSchema.parse(await evilOriginRes.json()).error.code).toBe(
      "UNAUTHORIZED",
    );

    const res503 = await testApp.request("/test-http-503");
    expect(res503.status).toBe(503);
    expect(res503.headers.get("Retry-After")).toBe("60");
    expect(res503.headers.get("X-Debug-Upstream")).toBeNull();
    expect(res503.headers.get("Content-Encoding")).toBeNull();
    const raw503Text = await res503.text();
    expect(raw503Text).not.toContain("redis://secret");
    expect(apiErrorResponseSchema.parse(JSON.parse(raw503Text)).error).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      message: "サーバー内部でエラーが発生しました",
    });
  });

  it("予期しない例外時は内部メッセージを露出せずログにも生メッセージを出さない", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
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
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("internal db password leak");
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

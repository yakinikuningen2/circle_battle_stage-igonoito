import type { CreatePostInput, PostResponse } from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackendApiError, buildPostsEndpointUrl, createBackendClient } from "./backend-client";

const sampleInput: CreatePostInput = {
  title: "LoGeek Gallery",
  url: "https://example.com/logeek",
  comment: "ハッカソンで作りました",
  status: "published",
  tags: ["TypeScript", "Hono"],
  authorDiscordId: "123456789012345678",
};

const sampleResponse: PostResponse = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "LoGeek Gallery",
  url: "https://example.com/logeek",
  comment: "ハッカソンで作りました",
  status: "published",
  tags: ["TypeScript", "Hono"],
  ogpImageUrl: null,
  createdAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
};

const SECRET = "super-secret-internal-token";

describe("buildPostsEndpointUrl", () => {
  it.each([
    ["http://localhost:8787", "http://localhost:8787/api/posts"],
    ["http://localhost:8787/", "http://localhost:8787/api/posts"],
    ["https://example.com/v1", "https://example.com/v1/api/posts"],
    ["https://example.com/v1/", "https://example.com/v1/api/posts"],
    ["https://example.com/v1///", "https://example.com/v1/api/posts"],
    ["https://example.com/v1?foo=bar#hash", "https://example.com/v1/api/posts"],
    ["https://example.com/v1/?foo=bar#hash", "https://example.com/v1/api/posts"],
  ])("ベースURL %s を %s に正しく結合する", (baseUrl, expected) => {
    expect(buildPostsEndpointUrl(baseUrl)).toBe(expected);
  });
});

describe("createBackendClient", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ベースパス付き URL でも X-Internal-Secret 付きで POST /api/posts を呼び出しタイマーを解放する", async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(sampleResponse), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const client = createBackendClient({
      baseUrl: "https://example.com/gallery/",
      internalApiSecret: SECRET,
      timeoutMs: 5000,
      fetchFn,
    });

    const result = await client.createPost(sampleInput);

    expect(result).toEqual(sampleResponse);
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://example.com/gallery/api/posts");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(init?.headers).toEqual({
      "Content-Type": "application/json",
      "X-Internal-Secret": SECRET,
    });
    expect(JSON.parse(String(init?.body))).toEqual(sampleInput);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("400 バリデーションエラー時はフィールド詳細を含むユーザー向けメッセージを返す", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "BAD_REQUEST",
            message: "入力値が不正です",
            details: {
              url: ["URLはhttpまたはhttpsスキームのみ許可されています"],
            },
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      fetchFn,
    });

    await expect(client.createPost(sampleInput)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      const apiError = error as BackendApiError;
      expect(apiError.statusCode).toBe(400);
      expect(apiError.userMessage).toContain("URLはhttpまたはhttpsスキームのみ許可されています");
      expect(apiError.userMessage).not.toContain(SECRET);
      return true;
    });
  });

  it.each([401, 403])(
    "%i 認証エラー時はトークンを含まないエラーメッセージを返す",
    async (status) => {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", message: SECRET },
          }),
          { status, headers: { "Content-Type": "application/json" } },
        ),
      );

      const client = createBackendClient({
        baseUrl: "http://localhost:8787",
        internalApiSecret: SECRET,
        fetchFn,
      });

      await expect(client.createPost(sampleInput)).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(BackendApiError);
        const apiError = error as BackendApiError;
        expect(apiError.statusCode).toBe(status);
        expect(apiError.userMessage).toContain("認証に失敗しました");
        expect(apiError.userMessage).not.toContain(SECRET);
        return true;
      });
    },
  );

  it("500 サーバーエラー時は内部詳細を露出せず汎用エラーを返す", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("postgres://secret@db:5432/app", { status: 500 }));

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      fetchFn,
    });

    await expect(client.createPost(sampleInput)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      const apiError = error as BackendApiError;
      expect(apiError.userMessage).toContain("作品一覧");
      expect(apiError.userMessage).not.toContain("postgres://");
      expect(apiError.userMessage).not.toContain(SECRET);
      return true;
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("fetch 待機中にタイムアウトすると AbortSignal が中断され BackendApiError を返す", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    });

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      timeoutMs: 250,
      fetchFn,
    });

    const requestPromise = client.createPost(sampleInput);
    const assertion = expect(requestPromise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      expect((error as BackendApiError).userMessage).toContain("作品一覧");
      return true;
    });

    await vi.advanceTimersByTimeAsync(250);
    await assertion;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("レスポンスボディ読み込み中にタイムアウトしても BackendApiError を返しタイマーを解放する", async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    const hangingResponse = {
      ok: true,
      status: 201,
      json: () => new Promise<unknown>(() => {}),
    } as unknown as Response;

    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      capturedSignal = init?.signal ?? undefined;
      return hangingResponse;
    });

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      timeoutMs: 300,
      fetchFn,
    });

    const requestPromise = client.createPost(sampleInput);
    const assertion = expect(requestPromise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      expect((error as BackendApiError).statusCode).toBe(201);
      expect((error as BackendApiError).userMessage).toContain("作品は登録されました");
      expect((error as BackendApiError).userMessage).toContain("作品一覧");
      return true;
    });

    await vi.advanceTimersByTimeAsync(300);
    await assertion;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("201 レスポンスが不正な JSON の場合は BackendApiError を返す", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{invalid-json", {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      fetchFn,
    });

    await expect(client.createPost(sampleInput)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      const apiError = error as BackendApiError;
      expect(apiError.statusCode).toBe(201);
      expect(apiError.userMessage).toContain("作品一覧");
      expect(apiError.userMessage).toContain("作品は登録されました");
      return true;
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("201 レスポンスがスキーマ違反の場合は BackendApiError を返す", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ...sampleResponse, id: "not-a-uuid" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      fetchFn,
    });

    await expect(client.createPost(sampleInput)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      const apiError = error as BackendApiError;
      expect(apiError.statusCode).toBe(201);
      expect(apiError.userMessage).toContain("作品一覧");
      expect(apiError.userMessage).toContain("作品は登録されました");
      return true;
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("ネットワークエラー時は接続失敗メッセージを返す", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1"));

    const client = createBackendClient({
      baseUrl: "http://localhost:8787",
      internalApiSecret: SECRET,
      fetchFn,
    });

    await expect(client.createPost(sampleInput)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BackendApiError);
      const apiError = error as BackendApiError;
      expect(apiError.userMessage).toContain("作品一覧");
      expect(apiError.userMessage).not.toContain("ECONNREFUSED");
      return true;
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

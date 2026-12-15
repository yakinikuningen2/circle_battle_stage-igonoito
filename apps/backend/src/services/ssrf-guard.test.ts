import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SsrfGuardError,
  isBlockedIpv4,
  isBlockedIpv6,
  safeFetchExternalResource,
  validateResolvedIpAddresses,
  validateSafeExternalUrl,
} from "./ssrf-guard";

describe("isBlockedIpv4 / isBlockedIpv6", () => {
  it("プライベート・ループバック・リンクローカル IPv4/IPv6 を検出する", () => {
    expect(isBlockedIpv4("127.0.0.1")).toBe(true);
    expect(isBlockedIpv4("169.254.169.254")).toBe(true);
    expect(isBlockedIpv4("10.0.0.1")).toBe(true);
    expect(isBlockedIpv4("172.16.0.1")).toBe(true);
    expect(isBlockedIpv4("192.168.1.1")).toBe(true);
    expect(isBlockedIpv4("100.64.0.1")).toBe(true);
    expect(isBlockedIpv4("0.0.0.0")).toBe(true);
    expect(isBlockedIpv4("93.184.216.34")).toBe(false);

    expect(isBlockedIpv6("::1")).toBe(true);
    expect(isBlockedIpv6("fe80::1")).toBe(true);
    expect(isBlockedIpv6("fc00::1")).toBe(true);
    expect(isBlockedIpv6("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIpv6("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIpv6("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });
});

describe("validateSafeExternalUrl", () => {
  it("明示許可リスト内の標準 HTTPS URL を許可する", () => {
    const parsed = validateSafeExternalUrl("https://api.github.com/repos/logeek/gallery/languages");
    expect(parsed.hostname).toBe("api.github.com");
  });

  it("不正なスキーム・認証情報付き・非標準ポートを拒否する", () => {
    expect(() => validateSafeExternalUrl("file:///etc/passwd")).toThrow(SsrfGuardError);
    expect(() => validateSafeExternalUrl("javascript:alert(1)")).toThrow(SsrfGuardError);
    expect(() => validateSafeExternalUrl("ftp://api.github.com/file")).toThrow(SsrfGuardError);
    expect(() => validateSafeExternalUrl("https://user:pass@api.github.com/repos")).toThrow(
      SsrfGuardError,
    );
    expect(() => validateSafeExternalUrl("https://api.github.com:8443/repos")).toThrow(
      SsrfGuardError,
    );
  });

  it("内部ホスト・IP リテラル・別表記 IP・ユーザー管理サブドメイン・許可外ホストを拒否する", () => {
    const blockedUrls = [
      "http://localhost/api",
      "http://127.0.0.1/api",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/",
      "http://172.16.0.1/",
      "http://192.168.0.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://metadata.google.internal/",
      "http://printer.local/",
      "https://evil.example.com/",
    ];

    for (const url of blockedUrls) {
      expect(() =>
        validateSafeExternalUrl(url, {
          allowedHosts: ["api.github.com", "user.github.io", "evil.pages.dev"],
        }),
      ).toThrow(SsrfGuardError);
    }

    expect(() =>
      validateSafeExternalUrl("https://user.github.io/site", {
        allowedHosts: ["user.github.io"],
      }),
    ).toThrow(SsrfGuardError);

    expect(() =>
      validateSafeExternalUrl("https://evil.pages.dev/", {
        allowedHosts: ["evil.pages.dev"],
      }),
    ).toThrow(SsrfGuardError);

    expect(() =>
      validateSafeExternalUrl("https://my-app.vercel.app/", {
        skipAllowlistCheck: true,
      }),
    ).toThrow(SsrfGuardError);
  });
});

describe("safeFetchExternalResource", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redirect: manual を指定して JSON レスポンスを安全に取得する", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ TypeScript: 1200 }), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }),
    );

    const result = await safeFetchExternalResource(
      "https://api.github.com/repos/logeek/gallery/languages",
      {
        allowedContentTypes: ["application/json"],
        fetchFn,
      },
    );

    expect(result.status).toBe(200);
    expect(JSON.parse(result.bodyText)).toEqual({ TypeScript: 1200 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("内部 IP や許可リスト外へのリダイレクトを拒否する", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );

    await expect(
      safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
        fetchFn,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("複数許可ホスト間でリダイレクトする場合、Authorization ヘッダを引き継がない", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://raw.githubusercontent.com/logeek/repo/main/data.json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    await safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
      allowedHosts: ["api.github.com", "raw.githubusercontent.com"],
      allowedContentTypes: ["application/json"],
      headers: { Authorization: "Bearer secret-gh-token" },
      fetchFn,
    });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    const firstHeaders = new Headers(fetchFn.mock.calls[0]?.[1]?.headers);
    const secondHeaders = new Headers(fetchFn.mock.calls[1]?.[1]?.headers);
    expect(firstHeaders.get("authorization")).toBe("Bearer secret-gh-token");
    expect(secondHeaders.get("authorization")).toBeNull();
  });

  it("同一ホストでも HTTPS から HTTP へのリダイレクトでは Authorization / Cookie ヘッダを引き継がない", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "http://api.github.com/repos/logeek/gallery/languages" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    await safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
      allowedHosts: ["api.github.com"],
      allowedContentTypes: ["application/json"],
      headers: {
        Authorization: "Bearer secret-gh-token",
        Cookie: "session=secret",
      },
      fetchFn,
    });

    expect(fetchFn).toHaveBeenCalledTimes(2);
    const firstHeaders = new Headers(fetchFn.mock.calls[0]?.[1]?.headers);
    const secondHeaders = new Headers(fetchFn.mock.calls[1]?.[1]?.headers);
    expect(firstHeaders.get("authorization")).toBe("Bearer secret-gh-token");
    expect(firstHeaders.get("cookie")).toBe("session=secret");
    expect(secondHeaders.get("authorization")).toBeNull();
    expect(secondHeaders.get("cookie")).toBeNull();
  });

  it("allowedProtocols に https: のみ指定された場合、HTTP リダイレクト先を拒否する", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: "http://api.github.com/repos/logeek/gallery/languages" },
      }),
    );

    await expect(
      safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
        allowedHosts: ["api.github.com"],
        allowedProtocols: ["https:"],
        fetchFn,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("許可されていない Content-Type を拒否する", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("<html></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );

    await expect(
      safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
        allowedContentTypes: ["application/json"],
        fetchFn,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
  });

  it("Content-Length または実ストリームのバイト数上限超過を拒否する", async () => {
    const tooLargeByHeader = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "1024",
        },
      }),
    );

    await expect(
      safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
        maxBytes: 128,
        fetchFn: tooLargeByHeader,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(100));
        controller.enqueue(new Uint8Array(100));
        controller.close();
      },
    });
    const tooLargeStream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
        maxBytes: 150,
        fetchFn: tooLargeStream,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
  });

  it("タイムアウト時にリクエストを中断してエラーを返す", async () => {
    const fetchFn = vi.fn<typeof fetch>((_input, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });

    await expect(
      safeFetchExternalResource("https://api.github.com/repos/logeek/gallery/languages", {
        timeoutMs: 20,
        fetchFn,
      }),
    ).rejects.toThrow();
  });

  it("truncateOnMaxBytes 指定時はちょうど maxBytes 受信した時点で次のチャンクを待たずに読み取りを終了する", async () => {
    const exactChunk = new TextEncoder().encode(
      "<html><head><title>LoGeekExact60</title></head></html>",
    );
    const paddedChunk = new Uint8Array(60);
    paddedChunk.set(exactChunk.subarray(0, Math.min(exactChunk.length, 60)));
    let cancelCalled = false;
    let pullCount = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        if (pullCount === 1) {
          controller.enqueue(paddedChunk);
          return;
        }
        // 2チャンク目が永遠に来ない（未クローズ）ストリームを模擬
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelCalled = true;
      },
    });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Vercel-Id": "hnd1::abc123",
        },
      }),
    );

    const result = await safeFetchExternalResource("https://showcase.logeek.dev/", {
      allowedHosts: ["showcase.logeek.dev"],
      allowedProtocols: ["https:"],
      allowedContentTypes: ["text/html"],
      maxBytes: 60,
      truncateOnMaxBytes: true,
      timeoutMs: 2_000,
      fetchFn,
    });

    expect(result.status).toBe(200);
    expect(result.headers["x-vercel-id"]).toBe("hnd1::abc123");
    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(result.bodyText).byteLength).toBe(60);
    expect(result.bodyText).toContain("<title>LoGeekExact60</title>");
    expect(cancelCalled).toBe(true);

    const completeFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("<html><head></head></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const completeResult = await safeFetchExternalResource("https://showcase.logeek.dev/", {
      allowedHosts: ["showcase.logeek.dev"],
      allowedProtocols: ["https:"],
      allowedContentTypes: ["text/html"],
      maxBytes: 120,
      truncateOnMaxBytes: true,
      fetchFn: completeFetch,
    });
    expect(completeResult.truncated).toBe(false);
  });

  it("リダイレクト応答（302）およびエラー応答の未消費ボディストリームを確実にキャンセルする", async () => {
    let redirectBodyCanceled = false;
    let blockedRedirectBodyCanceled = false;
    let errorBodyCanceled = false;

    const redirectStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("redirecting..."));
      },
      cancel() {
        redirectBodyCanceled = true;
      },
    });
    const blockedRedirectStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("blocked redirect body"));
      },
      cancel() {
        blockedRedirectBodyCanceled = true;
      },
    });
    const errorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("error body"));
      },
      cancel() {
        errorBodyCanceled = true;
      },
    });

    const fetchOkAfterRedirect = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(redirectStream, {
          status: 302,
          headers: { Location: "https://api.github.com/repos/logeek/gallery/languages" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ TypeScript: 100 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    await safeFetchExternalResource("https://api.github.com/old", {
      allowedHosts: ["api.github.com"],
      allowedContentTypes: ["application/json"],
      fetchFn: fetchOkAfterRedirect,
    });
    expect(redirectBodyCanceled).toBe(true);

    const fetchBlockedRedirect = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(blockedRedirectStream, {
        status: 302,
        headers: { Location: "http://127.0.0.1/admin" },
      }),
    );
    await expect(
      safeFetchExternalResource("https://api.github.com/old", {
        allowedHosts: ["api.github.com"],
        fetchFn: fetchBlockedRedirect,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
    expect(blockedRedirectBodyCanceled).toBe(true);

    const fetchServerError = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(errorStream, { status: 502 }));
    await expect(
      safeFetchExternalResource("https://api.github.com/old", {
        allowedHosts: ["api.github.com"],
        fetchFn: fetchServerError,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
    expect(errorBodyCanceled).toBe(true);
  });

  it("validateResolvedIpAddresses と enforcePublicDns で公開 IP を許可し、内部 IP・DNS Rebinding を初段・リダイレクト段ともに拒否する", async () => {
    expect(() => validateResolvedIpAddresses([])).toThrow(SsrfGuardError);
    expect(() => validateResolvedIpAddresses(["93.184.216.34", "127.0.0.1"])).toThrow(
      SsrfGuardError,
    );
    expect(() => validateResolvedIpAddresses(["::ffff:10.0.0.1"])).toThrow(SsrfGuardError);
    expect(() =>
      validateResolvedIpAddresses(["93.184.216.34", "2606:4700:4700::1111"]),
    ).not.toThrow();

    const blockedInitFetch = vi.fn<typeof fetch>();
    await expect(
      safeFetchExternalResource("https://my-app.vercel.app/", {
        skipAllowlistCheck: true,
        allowUserManagedSubdomains: true,
        allowedProtocols: ["https:"],
        enforcePublicDns: true,
        resolveDnsIps: async () => ["169.254.169.254"],
        fetchFn: blockedInitFetch,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
    expect(blockedInitFetch).not.toHaveBeenCalled();

    const redirectFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: "https://internal-hop.dev/secret" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      );

    await expect(
      safeFetchExternalResource("https://my-app.vercel.app/", {
        skipAllowlistCheck: true,
        allowUserManagedSubdomains: true,
        allowedProtocols: ["https:"],
        enforcePublicDns: true,
        resolveDnsIps: async (host) =>
          host === "my-app.vercel.app" ? ["76.76.21.21"] : ["10.0.0.8"],
        fetchFn: redirectFetch,
      }),
    ).rejects.toBeInstanceOf(SsrfGuardError);
    expect(redirectFetch).toHaveBeenCalledTimes(1);

    const okFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response("<html><meta property='og:image' content='/og.png' /></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const result = await safeFetchExternalResource("https://my-app.vercel.app/", {
      skipAllowlistCheck: true,
      allowUserManagedSubdomains: true,
      allowedProtocols: ["https:"],
      enforcePublicDns: true,
      resolveDnsIps: async () => ["76.76.21.21"],
      fetchFn: okFetch,
    });
    expect(result.status).toBe(200);
    expect(result.bodyText).toContain("og:image");
  });
});

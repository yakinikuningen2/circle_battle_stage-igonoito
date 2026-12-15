export const DEFAULT_FETCH_TIMEOUT_MS = 2_500;
export const DEFAULT_MAX_RESPONSE_BYTES = 65_536;
export const DEFAULT_MAX_REDIRECTS = 3;

export const ALLOWED_METADATA_API_HOSTS = ["api.github.com"] as const;

const USER_MANAGED_SUBDOMAIN_SUFFIXES = [
  "github.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
  "onrender.com",
  "fly.dev",
  "appspot.com",
] as const;

const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "ip6-localhost"]);

const DOCUMENTATION_OR_TEST_HOSTS = new Set(["example.com", "example.org", "example.net"]);

const DOCUMENTATION_OR_TEST_SUFFIXES = [
  ".example.com",
  ".example.org",
  ".example.net",
  ".example",
  ".test",
  ".invalid",
] as const;

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export class SsrfGuardError extends Error {
  readonly statusCode?: number;

  constructor(message: string, options?: { statusCode?: number }) {
    super(message);
    this.name = "SsrfGuardError";
    this.statusCode = options?.statusCode;
  }
}

export interface ValidateSafeUrlOptions {
  allowedHosts?: readonly string[];
  allowedProtocols?: readonly ("http:" | "https:")[];
  skipAllowlistCheck?: boolean;
  allowUserManagedSubdomains?: boolean;
}

export type DnsResolveFn = (hostname: string) => Promise<readonly string[]>;

export interface SafeFetchOptions {
  allowedHosts?: readonly string[];
  allowedProtocols?: readonly ("http:" | "https:")[];
  skipAllowlistCheck?: boolean;
  allowUserManagedSubdomains?: boolean;
  enforcePublicDns?: boolean;
  resolveDnsIps?: DnsResolveFn;
  allowedContentTypes?: readonly string[];
  truncateOnMaxBytes?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
}

export interface SafeFetchResult {
  status: number;
  url: string;
  contentType: string | null;
  headers: Record<string, string>;
  bodyText: string;
  truncated: boolean;
}

const ipv4ToUint32 = (octets: readonly number[]): number =>
  (((octets[0] ?? 0) << 24) |
    ((octets[1] ?? 0) << 16) |
    ((octets[2] ?? 0) << 8) |
    (octets[3] ?? 0)) >>>
  0;

const parseStandardIpv4 = (host: string): number[] | null => {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
};

/**
 * IPv4 アドレスがプライベート・ループバック・リンクローカル等の予約帯域かを判定する。
 */
export const isBlockedIpv4 = (host: string): boolean => {
  const octets = parseStandardIpv4(host);
  if (!octets) {
    return false;
  }
  const value = ipv4ToUint32(octets);
  const ranges: ReadonlyArray<readonly [number, number]> = [
    [ipv4ToUint32([0, 0, 0, 0]), ipv4ToUint32([0, 255, 255, 255])], // 0.0.0.0/8
    [ipv4ToUint32([10, 0, 0, 0]), ipv4ToUint32([10, 255, 255, 255])], // 10.0.0.0/8
    [ipv4ToUint32([100, 64, 0, 0]), ipv4ToUint32([100, 127, 255, 255])], // 100.64.0.0/10 (CGNAT)
    [ipv4ToUint32([127, 0, 0, 0]), ipv4ToUint32([127, 255, 255, 255])], // 127.0.0.0/8 (Loopback)
    [ipv4ToUint32([169, 254, 0, 0]), ipv4ToUint32([169, 254, 255, 255])], // 169.254.0.0/16 (Link-local / IMDS)
    [ipv4ToUint32([172, 16, 0, 0]), ipv4ToUint32([172, 31, 255, 255])], // 172.16.0.0/12
    [ipv4ToUint32([192, 0, 0, 0]), ipv4ToUint32([192, 0, 0, 255])], // 192.0.0.0/24
    [ipv4ToUint32([192, 0, 2, 0]), ipv4ToUint32([192, 0, 2, 255])], // 192.0.2.0/24 (TEST-NET-1)
    [ipv4ToUint32([192, 168, 0, 0]), ipv4ToUint32([192, 168, 255, 255])], // 192.168.0.0/16
    [ipv4ToUint32([198, 18, 0, 0]), ipv4ToUint32([198, 19, 255, 255])], // 198.18.0.0/15
    [ipv4ToUint32([198, 51, 100, 0]), ipv4ToUint32([198, 51, 100, 255])], // 198.51.100.0/24
    [ipv4ToUint32([203, 0, 113, 0]), ipv4ToUint32([203, 0, 113, 255])], // 203.0.113.0/24
    [ipv4ToUint32([224, 0, 0, 0]), ipv4ToUint32([255, 255, 255, 255])], // Multicast / Reserved
  ];

  return ranges.some(([start, end]) => value >= start && value <= end);
};

const extractEmbeddedIpv4FromIpv6 = (normalized: string): string | null => {
  const mappedPrefix = "::ffff:";
  if (!normalized.startsWith(mappedPrefix)) {
    return null;
  }
  const suffix = normalized.slice(mappedPrefix.length);
  if (parseStandardIpv4(suffix)) {
    return suffix;
  }
  const hexGroups = suffix.split(":");
  if (hexGroups.length === 2 && hexGroups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
    const hi = Number.parseInt(hexGroups[0] ?? "0", 16);
    const lo = Number.parseInt(hexGroups[1] ?? "0", 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
};

/**
 * IPv6 アドレスがループバック・リンクローカル・ULA・IPv4射影プライベート等かを判定する。
 */
export const isBlockedIpv6 = (rawHost: string): boolean => {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) {
    return false;
  }

  if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "0:0:0:0:0:0:0:0") {
    return true;
  }

  const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(host);
  if (embeddedIpv4 !== null && isBlockedIpv4(embeddedIpv4)) {
    return true;
  }

  const firstSegment = host.split(":")[0] ?? "";
  if (firstSegment.length > 0 && /^[0-9a-f]{1,4}$/.test(firstSegment)) {
    const firstWord = Number.parseInt(firstSegment, 16);
    // fc00::/7 (ULA)
    if ((firstWord & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 (Link-local)
    if ((firstWord & 0xffc0) === 0xfe80) {
      return true;
    }
    // ff00::/8 (Multicast)
    if ((firstWord & 0xff00) === 0xff00) {
      return true;
    }
  }

  return false;
};

const isNumericOrLiteralIpHostname = (host: string): boolean => {
  if (host.includes(":")) {
    return true;
  }
  // 10進単一整数表記・16進表記・8進表記や通常 IPv4 形式を広く IP リテラルとして検出する
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  const parts = host.split(".");
  return parts.length > 0 && parts.every((part) => /^(0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(part));
};

const isUserManagedSubdomain = (host: string): boolean => {
  return USER_MANAGED_SUBDOMAIN_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
};

const isDocumentationOrTestHost = (host: string): boolean => {
  return (
    DOCUMENTATION_OR_TEST_HOSTS.has(host) ||
    DOCUMENTATION_OR_TEST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  );
};

const normalizeHostname = (hostname: string): string => {
  return hostname.replace(/\.+$/, "").toLowerCase();
};

/**
 * 外部取得対象 URL を SSRF 対策ルールに基づいて検証する。
 * - http / https のみ許可（ポートも標準 80 / 443 のみ）
 * - 認証情報（user:pass@）を拒否
 * - ローカルホスト・IP リテラル・プライベート帯域・ユーザー管理サブドメインを拒否
 * - 明示許可ホスト（allowedHosts）に厳密一致する場合のみ許可
 */
export const validateSafeExternalUrl = (
  rawUrl: string,
  options: ValidateSafeUrlOptions = {},
): URL => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SsrfGuardError("無効な URL 形式です");
  }

  const allowedProtocols = options.allowedProtocols ?? ["http:", "https:"];
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !allowedProtocols.includes(parsed.protocol)
  ) {
    throw new SsrfGuardError("許可されていない URL スキームです");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new SsrfGuardError("認証情報を含む URL は許可されていません");
  }

  if (parsed.port !== "") {
    const isValidDefaultPort =
      (parsed.protocol === "http:" && parsed.port === "80") ||
      (parsed.protocol === "https:" && parsed.port === "443");
    if (!isValidDefaultPort) {
      throw new SsrfGuardError("標準ポート以外の指定は許可されていません");
    }
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host || !host.includes(".")) {
    throw new SsrfGuardError("許可されていないホスト名です");
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa")
  ) {
    throw new SsrfGuardError("内部ネットワーク向けホスト名は許可されていません");
  }

  if (isDocumentationOrTestHost(host)) {
    throw new SsrfGuardError("テスト・ドキュメント予約ドメインへのアクセスは許可されていません");
  }

  if (isBlockedIpv4(host) || isBlockedIpv6(host) || isNumericOrLiteralIpHostname(host)) {
    throw new SsrfGuardError("IP リテラルアドレスへのアクセスは許可されていません");
  }

  if (!options.allowUserManagedSubdomains && isUserManagedSubdomain(host)) {
    throw new SsrfGuardError("ユーザー管理サブドメインは許可されていません");
  }

  if (!options.skipAllowlistCheck) {
    const allowedHosts = (options.allowedHosts ?? ALLOWED_METADATA_API_HOSTS).map((item) =>
      normalizeHostname(item),
    );
    if (!allowedHosts.includes(host)) {
      throw new SsrfGuardError("許可リスト外のホストへのアクセスは許可されていません");
    }
  }

  return parsed;
};

const isAllowedContentType = (
  headerValue: string | null,
  allowedContentTypes: readonly string[] | undefined,
): boolean => {
  if (!allowedContentTypes || allowedContentTypes.length === 0) {
    return true;
  }
  if (!headerValue) {
    return false;
  }
  const mediaType = headerValue.split(";")[0]?.trim().toLowerCase() ?? "";
  return allowedContentTypes.some((allowed) => allowed.toLowerCase() === mediaType);
};

const readBodyWithByteLimit = async (
  response: Response,
  maxBytes: number,
  abortController: AbortController,
  truncateOnMaxBytes: boolean,
): Promise<{ bodyText: string; truncated: boolean }> => {
  const contentLengthHeader = response.headers.get("content-length");
  if (!truncateOnMaxBytes && contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      abortController.abort();
      throw new SsrfGuardError("レスポンスサイズが上限を超えています");
    }
  }

  if (!response.body) {
    return { bodyText: "", truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      if (truncateOnMaxBytes) {
        const remaining = maxBytes - totalBytes;
        if (value.byteLength >= remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
      } else if (totalBytes + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        abortController.abort();
        throw new SsrfGuardError("レスポンス読み取りサイズが上限を超えています");
      }
      totalBytes += value.byteLength;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return { bodyText: "", truncated };
  }
  if (chunks.length === 1) {
    return {
      bodyText: new TextDecoder().decode(chunks[0]),
      truncated,
    };
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    bodyText: new TextDecoder().decode(merged),
    truncated,
  };
};

const cancelResponseBodySafely = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // ignore stream cancel error
  }
};

const normalizeResponseHeaders = (headers: Headers): Record<string, string> => {
  const normalized: Record<string, string> = {};
  headers.forEach((value, key) => {
    normalized[key.toLowerCase()] = value;
  });
  return normalized;
};

export const isCloudflareWorkersRuntime = (): boolean => {
  const runtimeGlobal = globalThis as {
    WebSocketPair?: unknown;
    navigator?: { userAgent?: string };
  };
  return (
    typeof runtimeGlobal.WebSocketPair !== "undefined" ||
    runtimeGlobal.navigator?.userAgent === "Cloudflare-Workers"
  );
};

export const validateResolvedIpAddresses = (ips: readonly string[]): void => {
  if (ips.length === 0) {
    throw new SsrfGuardError("名前解決された IP アドレスが取得できませんでした");
  }
  for (const ip of ips) {
    const normalized = ip.trim();
    if (!normalized || isBlockedIpv4(normalized) || isBlockedIpv6(normalized)) {
      throw new SsrfGuardError("内部ネットワーク向け IP アドレスへのアクセスは許可されていません");
    }
  }
};

const fetchHttpsWithNodeDnsPinning = async (
  targetUrl: URL,
  headers: Headers,
  signal: AbortSignal,
): Promise<Response> => {
  const [{ lookup }, https, { Readable }] = await Promise.all([
    import("node:dns/promises"),
    import("node:https"),
    import("node:stream"),
  ]);

  const records = await lookup(normalizeHostname(targetUrl.hostname), { all: true });
  validateResolvedIpAddresses(records.map((entry) => entry.address));
  const pinned = records[0];
  if (!pinned) {
    throw new SsrfGuardError("名前解決された IP アドレスが取得できませんでした");
  }

  const headerEntries: Record<string, string> = {};
  headers.forEach((value, key) => {
    headerEntries[key] = value;
  });

  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      targetUrl,
      {
        method: "GET",
        headers: headerEntries,
        signal,
        // 検証済み IP を直接ソケットへ渡し、DNS Rebinding (TOCTOU) を防止する
        lookup: (_hostname, opts, callback) => {
          const cb = callback as (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void;
          if (typeof opts === "object" && opts !== null && opts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          cb(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") {
            responseHeaders.set(key, value);
          } else if (Array.isArray(value)) {
            responseHeaders.set(key, value.join(", "));
          }
        }
        const status = res.statusCode ?? 500;
        const body =
          status === 204 || status === 304
            ? null
            : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>);
        resolve(
          new Response(body, {
            status,
            statusText: res.statusMessage,
            headers: responseHeaders,
          }),
        );
      },
    );

    req.on("error", reject);
    req.end();
  });
};

/**
 * SSRF 対策（URL・リダイレクト再検証、タイムアウト、Content-Type、実バイト上限、Node.js 時の接続先 IP 固定）を適用して外部リソースを取得する。
 * `workerd` 非対応の `redirect: "error"` を使わず、`redirect: "manual"` で各ホップを検証する。
 */
export const safeFetchExternalResource = async (
  initialUrl: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const fetchFn = options.fetchFn;
  const allowedHosts = options.allowedHosts ?? ALLOWED_METADATA_API_HOSTS;
  const allowedProtocols = options.allowedProtocols;
  const truncateOnMaxBytes = options.truncateOnMaxBytes ?? false;

  const urlValidationOptions: ValidateSafeUrlOptions = {
    allowedHosts,
    allowedProtocols,
    skipAllowlistCheck: options.skipAllowlistCheck,
    allowUserManagedSubdomains: options.allowUserManagedSubdomains,
  };

  const initialParsed = validateSafeExternalUrl(initialUrl, urlValidationOptions);
  let currentUrl = initialParsed.toString();

  const abortController = new AbortController();
  const timeoutId = setTimeout(() => abortController.abort(), timeoutMs);

  try {
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
      const currentParsed = validateSafeExternalUrl(currentUrl, urlValidationOptions);
      if (options.enforcePublicDns && options.resolveDnsIps) {
        const resolvedIps = await options.resolveDnsIps(normalizeHostname(currentParsed.hostname));
        validateResolvedIpAddresses(resolvedIps);
      }

      const headers = new Headers(options.headers);
      // 初期オリジン（スキーム＋ホスト＋ポート）以外や非 HTTPS へ Authorization 等の認証ヘッダを転送しない
      if (currentParsed.origin !== initialParsed.origin || currentParsed.protocol !== "https:") {
        headers.delete("authorization");
        headers.delete("cookie");
      }

      const shouldUseNodeDnsPinning =
        options.enforcePublicDns === true &&
        !fetchFn &&
        !options.resolveDnsIps &&
        !isCloudflareWorkersRuntime() &&
        currentParsed.protocol === "https:";

      const response = shouldUseNodeDnsPinning
        ? await fetchHttpsWithNodeDnsPinning(currentParsed, headers, abortController.signal)
        : await (fetchFn ?? fetch)(currentParsed.toString(), {
            method: "GET",
            headers,
            redirect: "manual",
            signal: abortController.signal,
          });

      if (REDIRECT_STATUS_CODES.has(response.status)) {
        if (redirectCount >= maxRedirects) {
          await cancelResponseBodySafely(response);
          throw new SsrfGuardError("リダイレクト回数が上限を超えました");
        }
        const location = response.headers.get("location");
        if (!location) {
          await cancelResponseBodySafely(response);
          throw new SsrfGuardError("リダイレクト先に Location ヘッダがありません");
        }
        const nextUrl = new URL(location, currentParsed).toString();
        try {
          validateSafeExternalUrl(nextUrl, urlValidationOptions);
        } catch (error) {
          await cancelResponseBodySafely(response);
          throw error;
        }
        await cancelResponseBodySafely(response);
        currentUrl = nextUrl;
        continue;
      }

      if (!response.ok) {
        await cancelResponseBodySafely(response);
        throw new SsrfGuardError(`外部リソース取得に失敗しました (status=${response.status})`, {
          statusCode: response.status,
        });
      }

      const contentType = response.headers.get("content-type");
      if (!isAllowedContentType(contentType, options.allowedContentTypes)) {
        await cancelResponseBodySafely(response);
        abortController.abort();
        throw new SsrfGuardError("許可されていない Content-Type です");
      }

      const { bodyText, truncated } = await readBodyWithByteLimit(
        response,
        maxBytes,
        abortController,
        truncateOnMaxBytes,
      );
      return {
        status: response.status,
        url: currentParsed.toString(),
        contentType,
        headers: normalizeResponseHeaders(response.headers),
        bodyText,
        truncated,
      };
    }

    throw new SsrfGuardError("リダイレクト上限に達しました");
  } finally {
    clearTimeout(timeoutId);
  }
};

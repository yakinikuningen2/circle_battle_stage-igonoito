import { tagNameSchema } from "@logeek/shared";
import {
  ALLOWED_METADATA_API_HOSTS,
  safeFetchExternalResource,
  validateSafeExternalUrl,
} from "./ssrf-guard";

export const GITHUB_REPO_HOSTS = ["github.com", "www.github.com"] as const;
export const MAX_AUTO_EXTRACTED_TAGS = 5;
export const MAX_POST_TAGS = 10;

const GITHUB_API_ORIGIN = "https://api.github.com";

const GITHUB_OWNER_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const GITHUB_REPO_REGEX = /^[a-zA-Z0-9._-]{1,100}$/;

const RESERVED_GITHUB_OWNERS = new Set([
  "about",
  "collections",
  "events",
  "explore",
  "features",
  "login",
  "marketplace",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "search",
  "security",
  "settings",
  "signup",
  "site",
  "sponsors",
  "topics",
  "trending",
  "users",
]);

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
}

export interface ExtractedMetadata {
  tags: string[];
  ogpImageUrl: string | null;
}

export interface ExtractMetadataOptions {
  fetchFn?: typeof fetch;
  githubToken?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxTags?: number;
}

export type ExtractMetadataFn = (
  rawUrl: string,
  options?: ExtractMetadataOptions,
) => Promise<ExtractedMetadata>;

/**
 * GitHub リポジトリ URL（https://github.com/<owner>/<repo>）を検証・分解する。
 * GitHub 以外の URL や予約パス・不正リポジトリ名の場合は null を返す。
 */
export const parseGitHubRepositoryUrl = (rawUrl: string): ParsedGitHubRepo | null => {
  let parsed: URL;
  try {
    parsed = validateSafeExternalUrl(rawUrl, { allowedHosts: GITHUB_REPO_HOSTS });
  } catch {
    return null;
  }

  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return null;
  }

  const rawOwner = segments[0] ?? "";
  const rawRepo = (segments[1] ?? "").replace(/\.git$/i, "");

  if (
    !GITHUB_OWNER_REGEX.test(rawOwner) ||
    RESERVED_GITHUB_OWNERS.has(rawOwner.toLowerCase()) ||
    !GITHUB_REPO_REGEX.test(rawRepo) ||
    rawRepo === "." ||
    rawRepo === ".."
  ) {
    return null;
  }

  return {
    owner: rawOwner,
    repo: rawRepo,
  };
};

const parseGitHubLanguagesPayload = (rawJson: unknown, maxTags: number): string[] => {
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    return [];
  }

  const validEntries: Array<[string, number]> = [];
  for (const [language, bytes] of Object.entries(rawJson as Record<string, unknown>)) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
      continue;
    }
    const parsedTag = tagNameSchema.safeParse(language);
    if (!parsedTag.success) {
      continue;
    }
    validEntries.push([parsedTag.data, bytes]);
  }

  validEntries.sort((a, b) => {
    if (b[1] !== a[1]) {
      return b[1] - a[1];
    }
    return a[0].localeCompare(b[0]);
  });

  const result: string[] = [];
  const seenLower = new Set<string>();
  for (const [tag] of validEntries) {
    const key = tag.toLowerCase();
    if (seenLower.has(key)) {
      continue;
    }
    seenLower.add(key);
    result.push(tag);
    if (result.length >= maxTags) {
      break;
    }
  }

  return result;
};

/**
 * 手動タグを優先して残しつつ、自動抽出タグを大文字・小文字を区別せず重複除外してマージする。
 */
export const mergePostTags = (
  manualTags: readonly string[],
  extractedTags: readonly string[],
  limit: number = MAX_POST_TAGS,
): string[] => {
  const merged: string[] = [];
  const seenLower = new Set<string>();

  for (const tag of [...manualTags, ...extractedTags]) {
    const parsed = tagNameSchema.safeParse(tag);
    if (!parsed.success) {
      continue;
    }
    const normalized = parsed.data;
    const key = normalized.toLowerCase();
    if (seenLower.has(key)) {
      continue;
    }
    seenLower.add(key);
    merged.push(normalized);
    if (merged.length >= limit) {
      break;
    }
  }

  return merged;
};

/**
 * 作品 URL から公開メタデータ（GitHub 使用言語タグ）を抽出する。
 *
 * ※ 一般任意 URL からの HTML / OGP 画像取得は、Workers 上での DNS Rebinding 対策・
 *    許可ドメイン方針が未確定のため本実装では有効化せず、安全な固定 API ホスト
 *    （api.github.com）による GitHub 解析のみを実行する（#18 残課題）。
 */
export const extractMetadataFromUrl = async (
  rawUrl: string,
  options: ExtractMetadataOptions = {},
): Promise<ExtractedMetadata> => {
  const parsedRepo = parseGitHubRepositoryUrl(rawUrl);
  if (!parsedRepo) {
    return {
      tags: [],
      ogpImageUrl: null,
    };
  }

  const apiUrl = `${GITHUB_API_ORIGIN}/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}/languages`;
  const validatedApiUrl = validateSafeExternalUrl(apiUrl, {
    allowedHosts: ALLOWED_METADATA_API_HOSTS,
    allowedProtocols: ["https:"],
  });

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "LoGeek-Gallery-Metadata/1.0",
  };
  const trimmedToken = options.githubToken?.trim();
  // トークンは https://api.github.com 同一オリジン宛てに限定する
  if (trimmedToken && validatedApiUrl.origin === GITHUB_API_ORIGIN) {
    headers.Authorization = `Bearer ${trimmedToken}`;
  }

  const response = await safeFetchExternalResource(validatedApiUrl.toString(), {
    allowedHosts: ALLOWED_METADATA_API_HOSTS,
    allowedProtocols: ["https:"],
    allowedContentTypes: ["application/json"],
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    headers,
    fetchFn: options.fetchFn,
  });

  const parsedJson: unknown = JSON.parse(response.bodyText);
  const maxTags = Math.max(0, options.maxTags ?? MAX_AUTO_EXTRACTED_TAGS);
  const extractedTags = parseGitHubLanguagesPayload(parsedJson, maxTags);

  return {
    tags: extractedTags,
    ogpImageUrl: null,
  };
};

/**
 * 外部取得失敗・タイムアウト時も例外を投げず空結果へフォールバックする安全なラッパー。
 * 作品登録処理（POST / PATCH）を外部 API 障害で失敗させないために使用する。
 */
export const extractMetadataSafely: ExtractMetadataFn = async (
  rawUrl: string,
  options: ExtractMetadataOptions = {},
): Promise<ExtractedMetadata> => {
  try {
    return await extractMetadataFromUrl(rawUrl, options);
  } catch (error: unknown) {
    console.warn("Metadata extraction skipped due to external fetch error", {
      name: error instanceof Error ? error.name : "UnknownError",
    });
    return {
      tags: [],
      ogpImageUrl: null,
    };
  }
};

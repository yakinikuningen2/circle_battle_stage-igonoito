import { httpUrlSchema, tagNameSchema } from "@logeek/shared";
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
  preserveExistingAutoTags?: boolean;
  preserveExistingOgp?: boolean;
}

export interface ExtractMetadataOptions {
  fetchFn?: typeof fetch;
  githubToken?: string;
  allowedWebHosts?: readonly string[];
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

/**
 * GitHub Pages URL（https://<owner>.github.io/<repo>）から対応するリポジトリ候補を推定する。
 */
export const parseGitHubPagesUrl = (rawUrl: string): ParsedGitHubRepo | null => {
  let parsed: URL;
  try {
    parsed = validateSafeExternalUrl(rawUrl, {
      skipAllowlistCheck: true,
      allowUserManagedSubdomains: true,
    });
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const suffix = ".github.io";
  if (!host.endsWith(suffix) || host.length <= suffix.length) {
    return null;
  }

  const owner = host.slice(0, -suffix.length);
  if (!GITHUB_OWNER_REGEX.test(owner) || RESERVED_GITHUB_OWNERS.has(owner.toLowerCase())) {
    return null;
  }

  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  const firstSegment = segments[0];
  if (
    firstSegment &&
    GITHUB_REPO_REGEX.test(firstSegment) &&
    firstSegment !== "." &&
    firstSegment !== ".."
  ) {
    return { owner, repo: firstSegment };
  }

  return { owner, repo: `${owner}.github.io` };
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

interface HtmlCollectedMetadata {
  ogImages: string[];
  twitterImages: string[];
  generators: string[];
  scriptSrcs: string[];
  linkHrefs: string[];
}

const createEmptyCollectedMetadata = (): HtmlCollectedMetadata => ({
  ogImages: [],
  twitterImages: [],
  generators: [],
  scriptSrcs: [],
  linkHrefs: [],
});

const recordCollectedMetaTag = (
  collected: HtmlCollectedMetadata,
  key: string,
  content: string,
): void => {
  if (key === "og:image" || key === "og:image:secure_url" || key === "og:image:url") {
    collected.ogImages.push(content);
  } else if (key === "twitter:image" || key === "twitter:image:src") {
    collected.twitterImages.push(content);
  } else if (key === "generator") {
    collected.generators.push(content);
  }
};

const decodeBasicHtmlEntities = (value: string): string =>
  value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");

const extractAttributeValue = (tagFragment: string, attrName: string): string | null => {
  const pattern = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\\`]+))`,
    "i",
  );
  const match = pattern.exec(tagFragment);
  const raw = match?.[1] ?? match?.[2] ?? match?.[3];
  return raw !== undefined ? decodeBasicHtmlEntities(raw.trim()) : null;
};

const stripHtmlComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, "");

const collectHtmlMetadataFallback = (html: string): HtmlCollectedMetadata => {
  const collected = createEmptyCollectedMetadata();
  const uncommentedHtml = stripHtmlComments(html);

  for (const match of uncommentedHtml.matchAll(/<meta\b([^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    const content = extractAttributeValue(attrs, "content");
    if (!content) {
      continue;
    }
    const property = extractAttributeValue(attrs, "property")?.toLowerCase();
    const name = extractAttributeValue(attrs, "name")?.toLowerCase();
    const key = property ?? name;
    if (!key) {
      continue;
    }
    recordCollectedMetaTag(collected, key, content);
  }

  for (const match of uncommentedHtml.matchAll(/<script\b([^>]*)>/gi)) {
    const src = extractAttributeValue(match[1] ?? "", "src");
    if (src) {
      collected.scriptSrcs.push(src);
    }
  }

  for (const match of uncommentedHtml.matchAll(/<link\b([^>]*)>/gi)) {
    const href = extractAttributeValue(match[1] ?? "", "href");
    if (href) {
      collected.linkHrefs.push(href);
    }
  }

  return collected;
};

const collectHtmlMetadata = async (html: string): Promise<HtmlCollectedMetadata> => {
  if (typeof HTMLRewriter !== "function") {
    return collectHtmlMetadataFallback(html);
  }

  const collected = createEmptyCollectedMetadata();

  const rewriter = new HTMLRewriter()
    .on("meta", {
      element(element) {
        const content = element.getAttribute("content")?.trim();
        if (!content) {
          return;
        }
        const key = (
          element.getAttribute("property") ?? element.getAttribute("name")
        )?.toLowerCase();
        if (!key) {
          return;
        }
        recordCollectedMetaTag(collected, key, decodeBasicHtmlEntities(content));
      },
    })
    .on("script[src]", {
      element(element) {
        const src = element.getAttribute("src")?.trim();
        if (src) {
          collected.scriptSrcs.push(decodeBasicHtmlEntities(src));
        }
      },
    })
    .on("link[href]", {
      element(element) {
        const href = element.getAttribute("href")?.trim();
        if (href) {
          collected.linkHrefs.push(decodeBasicHtmlEntities(href));
        }
      },
    });

  await rewriter
    .transform(
      new Response(html, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    )
    .arrayBuffer();

  return collected;
};

const resolveSafeOgpImageUrl = (rawImageUrl: string | null, baseUrl: string): string | null => {
  if (!rawImageUrl) {
    return null;
  }
  const trimmed = rawImageUrl.trim();
  if (!trimmed) {
    return null;
  }

  let resolved: string;
  try {
    resolved = new URL(trimmed, baseUrl).toString();
  } catch {
    return null;
  }

  const schemaParsed = httpUrlSchema.safeParse(resolved);
  if (!schemaParsed.success) {
    return null;
  }

  try {
    // OGP 画像 URL は DB に文字列保存してブラウザ側 <img> で参照するのみで、サーバーからフェッチしない
    validateSafeExternalUrl(schemaParsed.data, {
      skipAllowlistCheck: true,
      allowUserManagedSubdomains: true,
      allowedProtocols: ["http:", "https:"],
    });
    return schemaParsed.data;
  } catch {
    return null;
  }
};

interface TechDetectionContext {
  url: URL;
  hostname: string;
  headers: Record<string, string>;
  htmlLower: string;
  generatorsLower: string[];
  scriptSrcsLower: string[];
  linkHrefsLower: string[];
}

interface TechRule {
  tags: readonly string[];
  matches: (ctx: TechDetectionContext) => boolean;
}

const hasAnySubstring = (values: readonly string[], needles: readonly string[]): boolean =>
  values.some((value) => needles.some((needle) => value.includes(needle)));

const TECH_DETECTION_RULES: readonly TechRule[] = [
  {
    tags: ["Next.js"],
    matches: (ctx) =>
      (ctx.headers["x-powered-by"]?.toLowerCase().includes("next.js") ?? false) ||
      ctx.headers["x-nextjs-cache"] !== undefined ||
      ctx.headers["x-nextjs-matched-path"] !== undefined ||
      ctx.headers["x-matched-path"] !== undefined ||
      ctx.htmlLower.includes("/_next/static/") ||
      ctx.htmlLower.includes("__next_data__") ||
      ctx.htmlLower.includes("self.__next_f") ||
      hasAnySubstring(ctx.scriptSrcsLower, ["/_next/static/"]),
  },
  {
    tags: ["Nuxt"],
    matches: (ctx) =>
      ctx.htmlLower.includes("/_nuxt/") ||
      ctx.htmlLower.includes("__nuxt__") ||
      ctx.htmlLower.includes('id="__nuxt"') ||
      ctx.htmlLower.includes("id='__nuxt'") ||
      hasAnySubstring(ctx.scriptSrcsLower, ["/_nuxt/"]),
  },
  {
    tags: ["Astro"],
    matches: (ctx) =>
      hasAnySubstring(ctx.generatorsLower, ["astro"]) ||
      ctx.htmlLower.includes("<astro-island") ||
      ctx.htmlLower.includes("/_astro/") ||
      hasAnySubstring(ctx.scriptSrcsLower, ["/_astro/"]) ||
      hasAnySubstring(ctx.linkHrefsLower, ["/_astro/"]),
  },
  {
    tags: ["SvelteKit"],
    matches: (ctx) =>
      ctx.htmlLower.includes("/_app/immutable/") ||
      ctx.htmlLower.includes("data-sveltekit-") ||
      hasAnySubstring(ctx.scriptSrcsLower, ["/_app/immutable/"]),
  },
  {
    tags: ["Remix"],
    matches: (ctx) =>
      ctx.htmlLower.includes("__remixcontext") || ctx.htmlLower.includes("__remixmanifest"),
  },
  {
    tags: ["Gatsby"],
    matches: (ctx) =>
      hasAnySubstring(ctx.generatorsLower, ["gatsby"]) || ctx.htmlLower.includes('id="___gatsby"'),
  },
  {
    tags: ["Streamlit", "Python"],
    matches: (ctx) =>
      ctx.htmlLower.includes("/_stcore/") ||
      ctx.htmlLower.includes("st-emotion-cache") ||
      ctx.htmlLower.includes("window.streamlit") ||
      ctx.htmlLower.includes("<title>streamlit</title>"),
  },
  {
    tags: ["Gradio", "Python"],
    matches: (ctx) =>
      ctx.htmlLower.includes("<gradio-app") || ctx.htmlLower.includes("window.gradio_config"),
  },
  {
    tags: ["PyScript", "Python"],
    matches: (ctx) =>
      ctx.htmlLower.includes("<py-script") ||
      ctx.htmlLower.includes("<py-config") ||
      hasAnySubstring(ctx.scriptSrcsLower, ["pyscript.net", "pyodide"]) ||
      hasAnySubstring(ctx.linkHrefsLower, ["pyscript.net"]),
  },
  {
    tags: ["Unity"],
    matches: (ctx) =>
      ctx.htmlLower.includes("createunityinstance") ||
      ctx.htmlLower.includes("unityloader") ||
      ctx.scriptSrcsLower.some((src) => src.includes("build/") && src.endsWith(".loader.js")),
  },
  {
    tags: ["Godot"],
    matches: (ctx) =>
      ctx.htmlLower.includes("godot_config") ||
      ctx.htmlLower.includes("godot_threads_enabled") ||
      /new\s+engine\(\s*godot_config\b/.test(ctx.htmlLower) ||
      ctx.scriptSrcsLower.some((src) => /(?:^|\/)godot(?:\.editor)?\.js(?:$|\?)/.test(src)),
  },
  {
    tags: ["Docusaurus"],
    matches: (ctx) => hasAnySubstring(ctx.generatorsLower, ["docusaurus"]),
  },
  {
    tags: ["VitePress"],
    matches: (ctx) => hasAnySubstring(ctx.generatorsLower, ["vitepress"]),
  },
  {
    tags: ["WordPress"],
    matches: (ctx) =>
      hasAnySubstring(ctx.generatorsLower, ["wordpress"]) ||
      ctx.htmlLower.includes("/wp-content/") ||
      ctx.htmlLower.includes("/wp-includes/"),
  },
  {
    tags: ["Vite"],
    matches: (ctx) =>
      hasAnySubstring(ctx.generatorsLower, ["vite"]) ||
      hasAnySubstring(ctx.scriptSrcsLower, ["/@vite/client", "/@vite/env"]) ||
      (ctx.htmlLower.includes('type="module"') &&
        ctx.scriptSrcsLower.some((src) =>
          /\/assets\/[^/?#]+-[a-z0-9_-]{6,}\.(?:js|mjs)(?:$|\?)/i.test(src),
        )),
  },
  {
    tags: ["Vercel"],
    matches: (ctx) =>
      ctx.headers["x-vercel-id"] !== undefined ||
      ctx.headers["server"]?.toLowerCase() === "vercel" ||
      ctx.hostname.endsWith(".vercel.app"),
  },
  {
    tags: ["Cloudflare Pages"],
    matches: (ctx) => ctx.hostname.endsWith(".pages.dev"),
  },
  {
    tags: ["Cloudflare Workers"],
    matches: (ctx) => ctx.hostname.endsWith(".workers.dev"),
  },
  {
    tags: ["GitHub Pages"],
    matches: (ctx) =>
      ctx.hostname.endsWith(".github.io") ||
      (ctx.headers["server"]?.toLowerCase() === "github.com" &&
        ctx.headers["x-github-request-id"] !== undefined),
  },
  {
    tags: ["Netlify"],
    matches: (ctx) =>
      ctx.headers["x-nf-request-id"] !== undefined ||
      ctx.headers["server"]?.toLowerCase() === "netlify" ||
      ctx.hostname.endsWith(".netlify.app"),
  },
  {
    tags: ["Render"],
    matches: (ctx) =>
      ctx.headers["x-render-origin-server"] !== undefined || ctx.hostname.endsWith(".onrender.com"),
  },
  {
    tags: ["Hugging Face Spaces"],
    matches: (ctx) =>
      ctx.hostname === "huggingface.co" && ctx.url.pathname.toLowerCase().startsWith("/spaces/"),
  },
];

const VITE_DERIVED_FRAMEWORKS = new Set(["Nuxt", "Astro", "SvelteKit", "Remix", "VitePress"]);

export const detectTechTagsFromWebSignals = (
  pageUrl: string,
  headers: Record<string, string>,
  html: string,
  collected: HtmlCollectedMetadata,
  maxTags: number = MAX_AUTO_EXTRACTED_TAGS,
): string[] => {
  if (maxTags <= 0) {
    return [];
  }

  const parsedUrl = new URL(pageUrl);
  const ctx: TechDetectionContext = {
    url: parsedUrl,
    hostname: parsedUrl.hostname.toLowerCase(),
    headers,
    htmlLower: html.toLowerCase(),
    generatorsLower: collected.generators.map((g) => g.toLowerCase()),
    scriptSrcsLower: collected.scriptSrcs.map((s) => s.toLowerCase()),
    linkHrefsLower: collected.linkHrefs.map((l) => l.toLowerCase()),
  };

  const detected: string[] = [];
  const seenLower = new Set<string>();

  for (const rule of TECH_DETECTION_RULES) {
    if (rule.tags.includes("Vite") && detected.some((tag) => VITE_DERIVED_FRAMEWORKS.has(tag))) {
      continue;
    }
    if (!rule.matches(ctx)) {
      continue;
    }
    for (const candidate of rule.tags) {
      const parsedTag = tagNameSchema.safeParse(candidate);
      if (!parsedTag.success) {
        continue;
      }
      const key = parsedTag.data.toLowerCase();
      if (seenLower.has(key)) {
        continue;
      }
      seenLower.add(key);
      detected.push(parsedTag.data);
      if (detected.length >= maxTags) {
        return detected;
      }
    }
  }

  return detected;
};

const fetchGitHubRepositoryLanguages = async (
  parsedRepo: ParsedGitHubRepo,
  options: ExtractMetadataOptions,
  maxTags: number,
): Promise<string[]> => {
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
  return parseGitHubLanguagesPayload(parsedJson, maxTags);
};

const resolveFirstSafeOgpImageUrl = (
  candidates: readonly string[],
  baseUrl: string,
): string | null => {
  for (const candidate of candidates) {
    const resolved = resolveSafeOgpImageUrl(candidate, baseUrl);
    if (resolved !== null) {
      return resolved;
    }
  }
  return null;
};

/**
 * HTML と HTTP ヘッダーから OGP 画像 URL と技術タグを抽出する。
 */
export const parseWebMetadataFromResponse = async (
  pageUrl: string,
  headers: Record<string, string>,
  html: string,
  maxTags: number = MAX_AUTO_EXTRACTED_TAGS,
): Promise<ExtractedMetadata> => {
  const uncommentedHtml = stripHtmlComments(html);
  const collected = await collectHtmlMetadata(uncommentedHtml);
  const ogpImageUrl = resolveFirstSafeOgpImageUrl(
    [...collected.ogImages, ...collected.twitterImages],
    pageUrl,
  );
  const tags = detectTechTagsFromWebSignals(pageUrl, headers, uncommentedHtml, collected, maxTags);

  return {
    tags,
    ogpImageUrl,
  };
};

const emptyHtmlCollectedMetadata = createEmptyCollectedMetadata();

const canFetchWebHost = (
  rawUrl: string,
  allowedWebHosts: readonly string[] | undefined,
): boolean => {
  if (!allowedWebHosts || allowedWebHosts.length === 0) {
    return false;
  }
  try {
    validateSafeExternalUrl(rawUrl, {
      allowedHosts: allowedWebHosts,
      allowedProtocols: ["https:"],
    });
    return true;
  } catch {
    return false;
  }
};

/**
 * 作品 URL から公開メタデータ（GitHub 使用言語タグ、許可ホストの OGP 画像・技術タグ、および URL 由来のホスティングタグ）を抽出する。
 *
 * ※ 一般任意ドメインへの直接フェッチは DNS Rebinding 対策・実接続 IP 検証を完了するまで無効化し、
 *    明示的に許可された非ユーザー管理ホスト（options.allowedWebHosts）のみ外部取得を行う。
 */
export const extractMetadataFromUrl = async (
  rawUrl: string,
  options: ExtractMetadataOptions = {},
): Promise<ExtractedMetadata> => {
  const maxTags = Math.max(0, options.maxTags ?? MAX_AUTO_EXTRACTED_TAGS);
  const parsedRepo = parseGitHubRepositoryUrl(rawUrl);
  if (parsedRepo) {
    const extractedTags = await fetchGitHubRepositoryLanguages(parsedRepo, options, maxTags);
    return {
      tags: extractedTags,
      ogpImageUrl: null,
    };
  }

  let webMetadata: ExtractedMetadata;
  const htmlFetched = canFetchWebHost(rawUrl, options.allowedWebHosts);
  if (htmlFetched) {
    const response = await safeFetchExternalResource(rawUrl, {
      allowedHosts: options.allowedWebHosts,
      allowedProtocols: ["https:"],
      allowedContentTypes: ["text/html", "application/xhtml+xml"],
      truncateOnMaxBytes: true,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      headers: {
        Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
        "User-Agent": "LoGeek-Gallery-Metadata/1.0",
      },
      fetchFn: options.fetchFn,
    });
    const parsedWeb = await parseWebMetadataFromResponse(
      response.url,
      response.headers,
      response.bodyText,
      maxTags,
    );
    webMetadata = response.truncated
      ? {
          ...parsedWeb,
          preserveExistingAutoTags: true,
          preserveExistingOgp: true,
        }
      : parsedWeb;
  } else {
    // 未検証の一般サイトへは外部取得せず、URL 自体から確実に判別できるホスティングタグのみ抽出する
    let urlOnlyTags: string[];
    try {
      validateSafeExternalUrl(rawUrl, {
        skipAllowlistCheck: true,
        allowUserManagedSubdomains: true,
        allowedProtocols: ["http:", "https:"],
      });
      urlOnlyTags = detectTechTagsFromWebSignals(
        rawUrl,
        {},
        "",
        emptyHtmlCollectedMetadata,
        maxTags,
      );
    } catch {
      urlOnlyTags = [];
    }
    webMetadata = {
      tags: urlOnlyTags,
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    };
  }

  const ghPagesRepo = parseGitHubPagesUrl(rawUrl);
  if (ghPagesRepo && maxTags > 0) {
    try {
      const ghLanguages = await fetchGitHubRepositoryLanguages(ghPagesRepo, options, maxTags);
      return {
        tags: mergePostTags(ghLanguages, webMetadata.tags, maxTags),
        ogpImageUrl: webMetadata.ogpImageUrl,
        ...(webMetadata.preserveExistingOgp ? { preserveExistingOgp: true } : {}),
        ...(htmlFetched && webMetadata.preserveExistingAutoTags
          ? { preserveExistingAutoTags: true }
          : {}),
      };
    } catch {
      // GitHub Pages の言語 API 取得だけ失敗した場合は部分失敗として既存の言語タグを保持させる
      return {
        tags: webMetadata.tags,
        ogpImageUrl: webMetadata.ogpImageUrl,
        preserveExistingAutoTags: true,
        ...(webMetadata.preserveExistingOgp ? { preserveExistingOgp: true } : {}),
      };
    }
  }

  return webMetadata;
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

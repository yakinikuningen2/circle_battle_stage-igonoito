import { githubUsernameSchema, httpUrlSchema, tagNameSchema } from "@logeek/shared";
import {
  ALLOWED_METADATA_API_HOSTS,
  DEFAULT_FETCH_TIMEOUT_MS,
  safeFetchExternalResource,
  SsrfGuardError,
  validateSafeExternalUrl,
  type DnsResolveFn,
} from "./ssrf-guard";

export const GITHUB_REPO_HOSTS = ["github.com", "www.github.com"] as const;
export const MAX_AUTO_EXTRACTED_TAGS = 5;
export const MAX_POST_TAGS = 10;
export const DEFAULT_TOTAL_EXTRACTION_TIMEOUT_MS = 4_500;

const GITHUB_API_ORIGIN = "https://api.github.com";
const GITHUB_USER_REPOS_PER_PAGE = 30;
const GITHUB_USER_REPOS_MAX_BYTES = 262_144;
const GITHUB_REPO_CONTENT_MAX_BYTES = 131_072;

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
  authorGithubUsername?: string | null;
  allowedWebHosts?: readonly string[];
  allowPublicWebFetch?: boolean;
  resolveDnsIps?: DnsResolveFn;
  timeoutMs?: number;
  totalTimeoutMs?: number;
  maxBytes?: number;
  maxTags?: number;
}

interface ExtractionRuntimeOptions extends ExtractMetadataOptions {
  deadlineMs?: number;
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

const parseGitHubLanguagesPayload = (rawJson: unknown, maxTags?: number): string[] => {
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
    if (maxTags !== undefined && result.length >= maxTags) {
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

const normalizeHtmlScriptSrcPath = (src: string): string => {
  const trimmed = src.trim();
  if (trimmed.startsWith("{{") || trimmed.startsWith("{%")) {
    const templateAssetMatch = /['"]([^'"]+\.(?:js|mjs)(?:[?#][^'"]*)?)['"]/i.exec(trimmed);
    if (templateAssetMatch?.[1]) {
      return templateAssetMatch[1].split(/[?#]/, 1)[0] ?? templateAssetMatch[1];
    }
  }
  return trimmed.split(/[?#]/, 1)[0] ?? trimmed;
};

const TECH_DETECTION_RULES_P5_PATH_REGEX =
  /(?:^|\/)p5(?:\.sound)?(?:\.min)?\.js$|\/p5(?:\.js)?@|\/p5\.js\//i;

const TECH_DETECTION_RULES_THREE_PATH_REGEX =
  /(?:^|\/)three(?:\.(?:module|core|min)){0,2}\.js$|\/three@|\/three\.js\//i;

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
    tags: ["p5.js"],
    matches: (ctx) =>
      ctx.hostname === "editor.p5js.org" ||
      ctx.scriptSrcsLower.some((src) =>
        TECH_DETECTION_RULES_P5_PATH_REGEX.test(normalizeHtmlScriptSrcPath(src)),
      ),
  },
  {
    tags: ["Three.js"],
    matches: (ctx) =>
      ctx.scriptSrcsLower.some((src) =>
        TECH_DETECTION_RULES_THREE_PATH_REGEX.test(normalizeHtmlScriptSrcPath(src)),
      ),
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

const resolveEffectiveTimeoutMs = (options: ExtractionRuntimeOptions): number => {
  const perRequestCap = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  if (options.deadlineMs === undefined) {
    return perRequestCap;
  }
  const remainingMs = options.deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new SsrfGuardError("外部メタデータ抽出の合計制限時間を超過しました");
  }
  return Math.max(1, Math.min(perRequestCap, remainingMs));
};

const fetchGitHubApiJson = async (
  apiPath: string,
  options: ExtractionRuntimeOptions,
  defaultMaxBytes?: number,
): Promise<unknown> => {
  const apiUrl = `${GITHUB_API_ORIGIN}${apiPath}`;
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
    timeoutMs: resolveEffectiveTimeoutMs(options),
    maxBytes: options.maxBytes ?? defaultMaxBytes,
    headers,
    fetchFn: options.fetchFn,
  });

  return JSON.parse(response.bodyText) as unknown;
};

const isPublicGitHubRepoMetadata = (rawJson: unknown): boolean => {
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    return false;
  }
  const record = rawJson as Record<string, unknown>;
  if (record.private !== false) {
    return false;
  }
  if (typeof record.visibility === "string" && record.visibility.toLowerCase() !== "public") {
    return false;
  }
  return true;
};

const fetchGitHubRepositoryLanguages = async (
  parsedRepo: ParsedGitHubRepo,
  options: ExtractionRuntimeOptions,
  maxTags?: number,
  skipVisibilityCheck: boolean = false,
): Promise<string[]> => {
  const repoBasePath = `/repos/${encodeURIComponent(parsedRepo.owner)}/${encodeURIComponent(parsedRepo.repo)}`;
  const hasToken = Boolean(options.githubToken?.trim());

  if (hasToken && !skipVisibilityCheck) {
    // トークン設定時は非公開リポジトリの言語情報を公開タグへ出さないよう公開状態を同時確認する
    const [repoMetaJson, languagesJson] = await Promise.all([
      fetchGitHubApiJson(repoBasePath, options),
      fetchGitHubApiJson(`${repoBasePath}/languages`, options),
    ]);
    if (!isPublicGitHubRepoMetadata(repoMetaJson)) {
      return [];
    }
    return parseGitHubLanguagesPayload(languagesJson, maxTags);
  }

  const parsedJson = await fetchGitHubApiJson(`${repoBasePath}/languages`, options);
  return parseGitHubLanguagesPayload(parsedJson, maxTags);
};

interface AuthorGitHubRepository {
  owner: string;
  name: string;
  homepage: string | null;
  language: string | null;
  topics: string[];
  fork: boolean;
  archived: boolean;
}

interface ComparableUrlParts {
  hostname: string;
  host: string;
  path: string;
  query: string;
  hash: string;
  full: string;
}

const USER_MANAGED_SUBDOMAIN_HOST_SUFFIXES = [
  ".github.io",
  ".pages.dev",
  ".workers.dev",
  ".vercel.app",
  ".netlify.app",
  ".onrender.com",
  ".fly.dev",
  ".herokuapp.com",
  ".appspot.com",
] as const;

const MULTI_TENANT_ROOT_HOSTS = new Set([
  "github.com",
  "github.io",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "vercel.com",
  "netlify.app",
  "netlify.com",
  "onrender.com",
  "fly.dev",
  "herokuapp.com",
  "appspot.com",
  "huggingface.co",
  "itch.io",
  "unityroom.com",
  "qiita.com",
  "zenn.dev",
  "note.com",
  "codepen.io",
  "codesandbox.io",
  "stackblitz.com",
  "replit.com",
  "glitch.com",
  "youtube.com",
  "youtu.be",
  "vimeo.com",
  "speakerdeck.com",
  "slideshare.net",
  "nicovideo.jp",
  "twitch.tv",
  "x.com",
  "twitter.com",
  "medium.com",
  "dev.to",
  "hashnode.dev",
  "notion.site",
  "figma.com",
  "scratch.mit.edu",
  "editor.p5js.org",
]);

const GENERIC_REPO_SLUGS = new Set([
  "app",
  "apps",
  "web",
  "site",
  "docs",
  "doc",
  "blog",
  "portfolio",
  "project",
  "projects",
  "work",
  "works",
  "demo",
  "test",
  "index",
  "home",
  "main",
  "api",
  "watch",
  "post",
  "posts",
  "article",
  "articles",
  "user",
  "users",
  "video",
  "videos",
  "channel",
  "profile",
]);

const GITHUB_TOPIC_TO_TAG: Record<string, string> = {
  nextjs: "Next.js",
  "next-js": "Next.js",
  next: "Next.js",
  react: "React",
  reactjs: "React",
  vue: "Vue.js",
  vuejs: "Vue.js",
  nuxt: "Nuxt",
  nuxtjs: "Nuxt",
  astro: "Astro",
  svelte: "Svelte",
  sveltekit: "SvelteKit",
  remix: "Remix",
  solid: "SolidJS",
  solidjs: "SolidJS",
  typescript: "TypeScript",
  javascript: "JavaScript",
  tailwind: "Tailwind CSS",
  tailwindcss: "Tailwind CSS",
  "tailwind-css": "Tailwind CSS",
  shadcn: "shadcn/ui",
  "shadcn-ui": "shadcn/ui",
  vite: "Vite",
  p5: "p5.js",
  p5js: "p5.js",
  "p5-js": "p5.js",
  processing: "Processing",
  threejs: "Three.js",
  "three-js": "Three.js",
  pixijs: "PixiJS",
  phaser: "Phaser",
  webgl: "WebGL",
  webgpu: "WebGPU",
  canvas: "Canvas",
  pwa: "PWA",
  hono: "Hono",
  express: "Express",
  expressjs: "Express",
  fastify: "Fastify",
  nestjs: "NestJS",
  node: "Node.js",
  nodejs: "Node.js",
  "node-js": "Node.js",
  deno: "Deno",
  bun: "Bun",
  prisma: "Prisma",
  drizzle: "Drizzle",
  "drizzle-orm": "Drizzle",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  redis: "Redis",
  supabase: "Supabase",
  firebase: "Firebase",
  graphql: "GraphQL",
  trpc: "tRPC",
  websocket: "WebSocket",
  websockets: "WebSocket",
  docker: "Docker",
  "cloudflare-workers": "Cloudflare Workers",
  "cloudflare-pages": "Cloudflare Pages",
  vercel: "Vercel",
  python: "Python",
  fastapi: "FastAPI",
  django: "Django",
  flask: "Flask",
  streamlit: "Streamlit",
  gradio: "Gradio",
  pytorch: "PyTorch",
  tensorflow: "TensorFlow",
  "scikit-learn": "scikit-learn",
  langchain: "LangChain",
  openai: "OpenAI",
  gemini: "Gemini",
  llm: "LLM",
  rust: "Rust",
  axum: "Axum",
  "actix-web": "Actix Web",
  tauri: "Tauri",
  bevy: "Bevy",
  go: "Go",
  golang: "Go",
  gin: "Gin",
  unity: "Unity",
  godot: "Godot",
  flutter: "Flutter",
  dart: "Dart",
  "react-native": "React Native",
  swift: "Swift",
  kotlin: "Kotlin",
  electron: "Electron",
  wasm: "WebAssembly",
  webassembly: "WebAssembly",
};

const NPM_PACKAGE_RULES: ReadonlyArray<readonly [string, string]> = [
  ["next", "Next.js"],
  ["nuxt", "Nuxt"],
  ["astro", "Astro"],
  ["@sveltejs/kit", "SvelteKit"],
  ["@remix-run/react", "Remix"],
  ["hono", "Hono"],
  ["express", "Express"],
  ["fastify", "Fastify"],
  ["@nestjs/core", "NestJS"],
  ["react", "React"],
  ["react-dom", "React"],
  ["vue", "Vue.js"],
  ["svelte", "Svelte"],
  ["solid-js", "SolidJS"],
  ["react-native", "React Native"],
  ["expo", "Expo"],
  ["electron", "Electron"],
  ["@tauri-apps/api", "Tauri"],
  ["tailwindcss", "Tailwind CSS"],
  ["@tailwindcss/vite", "Tailwind CSS"],
  ["@tailwindcss/postcss", "Tailwind CSS"],
  ["three", "Three.js"],
  ["p5", "p5.js"],
  ["@types/p5", "p5.js"],
  ["react-p5", "p5.js"],
  ["@p5-wrapper/react", "p5.js"],
  ["phaser", "Phaser"],
  ["pixi.js", "PixiJS"],
  ["d3", "D3.js"],
  ["recharts", "Recharts"],
  ["framer-motion", "Motion"],
  ["motion", "Motion"],
  ["drizzle-orm", "Drizzle"],
  ["prisma", "Prisma"],
  ["@prisma/client", "Prisma"],
  ["@supabase/supabase-js", "Supabase"],
  ["firebase", "Firebase"],
  ["@trpc/server", "tRPC"],
  ["@trpc/client", "tRPC"],
  ["graphql", "GraphQL"],
  ["zod", "Zod"],
  ["vite", "Vite"],
];

const PYTHON_PACKAGE_RULES: ReadonlyArray<readonly [string, string]> = [
  ["fastapi", "FastAPI"],
  ["django", "Django"],
  ["flask", "Flask"],
  ["streamlit", "Streamlit"],
  ["gradio", "Gradio"],
  ["torch", "PyTorch"],
  ["pytorch", "PyTorch"],
  ["tensorflow", "TensorFlow"],
  ["scikit-learn", "scikit-learn"],
  ["langchain", "LangChain"],
  ["pygame", "Pygame"],
  ["pandas", "Pandas"],
  ["numpy", "NumPy"],
  ["pydantic", "Pydantic"],
  ["discord.py", "discord.py"],
];

const RUST_CRATE_RULES: ReadonlyArray<readonly [string, string]> = [
  ["axum", "Axum"],
  ["actix-web", "Actix Web"],
  ["rocket", "Rocket"],
  ["bevy", "Bevy"],
  ["tauri", "Tauri"],
  ["egui", "egui"],
  ["eframe", "egui"],
  ["tokio", "Tokio"],
  ["serde", "Serde"],
  ["wasm-bindgen", "WebAssembly"],
];

const GO_MODULE_RULES: ReadonlyArray<readonly [string, string]> = [
  ["github.com/gin-gonic/gin", "Gin"],
  ["github.com/labstack/echo", "Echo"],
  ["github.com/gofiber/fiber", "Fiber"],
  ["github.com/hajimehoshi/ebiten", "Ebitengine"],
];

const normalizeComparableUrl = (rawUrl: string): ComparableUrlParts | null => {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  const path = parsed.pathname.replace(/\/+$/, "");
  const sortedEntries = Array.from(parsed.searchParams.entries()).sort(([ka, va], [kb, vb]) => {
    const keyDiff = ka.localeCompare(kb);
    return keyDiff !== 0 ? keyDiff : va.localeCompare(vb);
  });
  const normalizedQueryString = new URLSearchParams(sortedEntries).toString();
  const query = normalizedQueryString ? `?${normalizedQueryString}` : "";
  const hash = parsed.hash && parsed.hash !== "#" ? parsed.hash.replace(/\/+$/, "") : "";
  return {
    hostname,
    host,
    path,
    query,
    hash,
    full: `${host}${path}${query}${hash}`,
  };
};

const isSafeGitHubRepoSegment = (owner: string, repo: string): boolean =>
  GITHUB_OWNER_REGEX.test(owner) &&
  !RESERVED_GITHUB_OWNERS.has(owner.toLowerCase()) &&
  GITHUB_REPO_REGEX.test(repo) &&
  repo !== "." &&
  repo !== "..";

const parseAuthorRepositoriesPayload = (
  rawJson: unknown,
  fallbackOwner: string,
): AuthorGitHubRepository[] => {
  if (!Array.isArray(rawJson)) {
    return [];
  }

  const repos: AuthorGitHubRepository[] = [];
  for (const item of rawJson) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (
      record.private === true ||
      (typeof record.visibility === "string" && record.visibility.toLowerCase() !== "public")
    ) {
      continue;
    }
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const ownerObj =
      typeof record.owner === "object" && record.owner !== null && !Array.isArray(record.owner)
        ? (record.owner as Record<string, unknown>)
        : null;
    const owner =
      ownerObj && typeof ownerObj.login === "string" ? ownerObj.login.trim() : fallbackOwner;
    if (!isSafeGitHubRepoSegment(owner, name)) {
      continue;
    }

    const homepage =
      typeof record.homepage === "string" && record.homepage.trim().length > 0
        ? record.homepage.trim()
        : null;
    const language =
      typeof record.language === "string" && record.language.trim().length > 0
        ? record.language.trim()
        : null;
    const topics = Array.isArray(record.topics)
      ? record.topics.filter((topic): topic is string => typeof topic === "string")
      : [];

    repos.push({
      owner,
      name,
      homepage,
      language,
      topics,
      fork: record.fork === true,
      archived: record.archived === true,
    });
  }

  return repos;
};

const preferActiveNonForkRepos = (
  candidates: readonly AuthorGitHubRepository[],
): AuthorGitHubRepository[] => {
  const nonForkNonArchived = candidates.filter((repo) => !repo.fork && !repo.archived);
  if (nonForkNonArchived.length > 0) {
    return nonForkNonArchived;
  }
  const nonFork = candidates.filter((repo) => !repo.fork);
  return nonFork.length > 0 ? nonFork : [...candidates];
};

const extractSlugCandidatesFromUrl = (target: ComparableUrlParts): string[] => {
  if (target.query !== "" || target.hash !== "") {
    return [];
  }

  const slugs = new Set<string>();

  for (const suffix of USER_MANAGED_SUBDOMAIN_HOST_SUFFIXES) {
    if (
      target.host === target.hostname &&
      target.hostname.endsWith(suffix) &&
      target.hostname.length > suffix.length
    ) {
      const subdomain = target.hostname.slice(0, -suffix.length);
      if (subdomain && !subdomain.includes(".")) {
        slugs.add(subdomain.toLowerCase());
      }
    }
  }

  if (!MULTI_TENANT_ROOT_HOSTS.has(target.hostname)) {
    const pathSegments = target.path.split("/").filter((part) => part.length > 0);
    if (pathSegments.length === 1 && pathSegments[0]) {
      slugs.add(pathSegments[0].toLowerCase());
    }
  }

  return Array.from(slugs).filter((slug) => slug.length >= 3 && !GENERIC_REPO_SLUGS.has(slug));
};

/**
 * 作品 URL に対応する投稿者の公開リポジトリを厳格な優先順で特定する。
 * クエリ・ハッシュ・ポートの違いを区別し、別の homepage が設定されたリポジトリや複数候補への曖昧一致を除外する。
 */
const findMatchingAuthorRepository = (
  targetUrl: string,
  repos: readonly AuthorGitHubRepository[],
): AuthorGitHubRepository | null => {
  const target = normalizeComparableUrl(targetUrl);
  if (!target || repos.length === 0) {
    return null;
  }

  // 各リポジトリの homepage 正規化（new URL() + クエリ整列）を最大 1 回だけ実行して Stage 1〜3 で使い回す
  const normalizedEntries = repos.map((repo) => ({
    repo,
    normalizedHomepage: repo.homepage ? normalizeComparableUrl(repo.homepage) : null,
  }));

  const exactHomepageMatches = preferActiveNonForkRepos(
    normalizedEntries
      .filter(
        ({ normalizedHomepage }) =>
          normalizedHomepage !== null && normalizedHomepage.full === target.full,
      )
      .map(({ repo }) => repo),
  );
  if (exactHomepageMatches.length === 1) {
    return exactHomepageMatches[0] ?? null;
  }
  if (exactHomepageMatches.length > 1) {
    return null;
  }

  if (target.query === "" && target.hash === "" && !MULTI_TENANT_ROOT_HOSTS.has(target.hostname)) {
    const hostRootMatches = preferActiveNonForkRepos(
      normalizedEntries
        .filter(
          ({ normalizedHomepage }) =>
            normalizedHomepage !== null &&
            normalizedHomepage.path === "" &&
            normalizedHomepage.query === "" &&
            normalizedHomepage.hash === "" &&
            normalizedHomepage.host === target.host,
        )
        .map(({ repo }) => repo),
    );
    if (hostRootMatches.length === 1) {
      return hostRootMatches[0] ?? null;
    }
  }

  const slugCandidates = extractSlugCandidatesFromUrl(target);
  if (slugCandidates.length === 0) {
    return null;
  }
  const slugCandidateSet = new Set(slugCandidates);
  const slugMatchedRepos = preferActiveNonForkRepos(
    normalizedEntries
      .filter(({ repo, normalizedHomepage }) => {
        if (!slugCandidateSet.has(repo.name.toLowerCase())) {
          return false;
        }
        // 別の有効な公開 URL が設定されているリポジトリは、名前が一致しても別作品として除外する
        if (repo.homepage && normalizedHomepage !== null) {
          return false;
        }
        return true;
      })
      .map(({ repo }) => repo),
  );
  // サブドメインとパス等で別々の複数リポジトリに一致する場合は曖昧なため自動付与を見送る
  if (slugMatchedRepos.length === 1) {
    return slugMatchedRepos[0] ?? null;
  }

  return null;
};

const normalizeGitHubTopicsToTechTags = (topics: readonly string[]): string[] => {
  const tags: string[] = [];
  for (const topic of topics) {
    const mapped = GITHUB_TOPIC_TO_TAG[topic.trim().toLowerCase()];
    if (mapped) {
      tags.push(mapped);
    }
  }
  return mergePostTags(tags, [], MAX_AUTO_EXTRACTED_TAGS);
};

const decodeGitHubFileContentPayload = (rawJson: unknown): string | null => {
  if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
    return null;
  }
  const record = rawJson as Record<string, unknown>;
  if (record.encoding !== "base64" || typeof record.content !== "string") {
    return null;
  }
  const cleanedBase64 = record.content.replace(/\s+/g, "");
  if (!cleanedBase64) {
    return "";
  }
  try {
    const binary = atob(cleanedBase64);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
};

const parsePackageJsonTechTags = (packageJsonText: string): { tags: string[]; failed: boolean } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonText);
  } catch {
    return { tags: [], failed: true };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { tags: [], failed: true };
  }

  const record = parsed as Record<string, unknown>;
  const depNames = new Set<string>();
  for (const field of ["dependencies", "devDependencies"] as const) {
    const deps = record[field];
    if (typeof deps === "object" && deps !== null && !Array.isArray(deps)) {
      for (const pkgName of Object.keys(deps)) {
        depNames.add(pkgName.toLowerCase());
      }
    }
  }

  const detected: string[] = [];
  for (const [pkg, tag] of NPM_PACKAGE_RULES) {
    if (!depNames.has(pkg)) {
      continue;
    }
    if (tag === "Vite" && detected.some((existing) => VITE_DERIVED_FRAMEWORKS.has(existing))) {
      continue;
    }
    detected.push(tag);
  }
  return {
    tags: mergePostTags(detected, [], MAX_AUTO_EXTRACTED_TAGS),
    failed: false,
  };
};

export const extractTechTagsFromPackageJsonText = (packageJsonText: string): string[] =>
  parsePackageJsonTechTags(packageJsonText).tags;

const stripHashCommentsPerLine = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => {
      let quote: '"' | "'" | null = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quote !== null) {
          if (ch === "\\" && quote === '"') {
            i += 1;
            continue;
          }
          if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "#") {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");

const stripSlashCommentsPerLine = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

const normalizePythonPackageName = (rawName: string): string =>
  rawName.trim().toLowerCase().replace(/_/g, "-");

const mapPackageNamesToTags = (
  packageNames: ReadonlySet<string>,
  rules: ReadonlyArray<readonly [string, string]>,
  normalizeFn: (name: string) => string = (name) => name.toLowerCase(),
): string[] => {
  const normalizedSet = new Set(Array.from(packageNames, normalizeFn));
  const detected: string[] = [];
  for (const [needle, tag] of rules) {
    if (normalizedSet.has(normalizeFn(needle))) {
      detected.push(tag);
    }
  }
  return mergePostTags(detected, [], MAX_AUTO_EXTRACTED_TAGS);
};

const extractPythonPackageNameFromSpec = (rawSpec: string): string | null => {
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    return null;
  }
  const match = /^([a-zA-Z0-9._-]+)/.exec(trimmed);
  return match?.[1] ? match[1] : null;
};

const extractQuotedStrings = (text: string): string[] => {
  const values: string[] = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g;
  for (const match of text.matchAll(pattern)) {
    const val = match[1] ?? match[2];
    if (val !== undefined) {
      values.push(val);
    }
  }
  return values;
};

const hasClosingArrayBracketOutsideQuotes = (rawArrayBuffer: string): boolean => {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < rawArrayBuffer.length; i += 1) {
    const ch = rawArrayBuffer[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth <= 0) {
        return true;
      }
    }
  }
  return false;
};

const extractPythonDependenciesFromPyproject = (
  tomlText: string,
): { tags: string[]; hasRuntimeDependencies: boolean } => {
  const uncommented = stripHashCommentsPerLine(tomlText);
  const lines = uncommented.split(/\r?\n/);
  const runtimePackageNames = new Set<string>();
  const devOrOptionalPackageNames = new Set<string>();
  let section = "";
  let collectingArray = false;
  let collectingRuntimeArray = false;
  let arrayBuffer = "";

  const flushArraySpecs = (rawArrayBody: string, isRuntime: boolean) => {
    const targetSet = isRuntime ? runtimePackageNames : devOrOptionalPackageNames;
    for (const spec of extractQuotedStrings(rawArrayBody)) {
      const pkg = extractPythonPackageNameFromSpec(spec);
      if (pkg) {
        targetSet.add(pkg);
      }
    }
  };

  const isArrayDependencySection = (sec: string): boolean =>
    sec === "project" || sec === "project.optional-dependencies" || sec === "dependency-groups";

  const isRuntimeTableSection = (sec: string): boolean => sec === "tool.poetry.dependencies";

  const isDevTableSection = (sec: string): boolean =>
    sec === "tool.poetry.dev-dependencies" ||
    /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(sec);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    if (collectingArray) {
      arrayBuffer += `\n${line}`;
      if (hasClosingArrayBracketOutsideQuotes(arrayBuffer)) {
        flushArraySpecs(arrayBuffer, collectingRuntimeArray);
        collectingArray = false;
        collectingRuntimeArray = false;
        arrayBuffer = "";
      }
      continue;
    }

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1]) {
      section = sectionMatch[1].trim().toLowerCase();
      continue;
    }

    if (isArrayDependencySection(section)) {
      const assignMatch = /^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
      if (!assignMatch) {
        continue;
      }
      const key = (assignMatch[1] ?? "").toLowerCase();
      const rhs = (assignMatch[2] ?? "").trim();
      const isDepArrayKey = section === "project" ? key === "dependencies" : true;
      if (!isDepArrayKey || !rhs.startsWith("[")) {
        continue;
      }
      const isRuntime = section === "project" && key === "dependencies";
      if (hasClosingArrayBracketOutsideQuotes(rhs)) {
        flushArraySpecs(rhs, isRuntime);
      } else {
        collectingArray = true;
        collectingRuntimeArray = isRuntime;
        arrayBuffer = rhs;
      }
      continue;
    }

    if (isRuntimeTableSection(section) || isDevTableSection(section)) {
      const kvMatch = /^([a-zA-Z0-9._-]+)\s*=/.exec(line);
      if (kvMatch?.[1] && kvMatch[1].toLowerCase() !== "python") {
        const targetSet = isRuntimeTableSection(section)
          ? runtimePackageNames
          : devOrOptionalPackageNames;
        targetSet.add(kvMatch[1]);
      }
    }
  }

  const allPackages = new Set([...runtimePackageNames, ...devOrOptionalPackageNames]);
  return {
    tags: mapPackageNamesToTags(allPackages, PYTHON_PACKAGE_RULES, normalizePythonPackageName),
    hasRuntimeDependencies: runtimePackageNames.size > 0,
  };
};

const extractPythonTagsFromRequirementsText = (reqText: string): string[] => {
  const uncommented = stripHashCommentsPerLine(reqText);
  const packageNames = new Set<string>();
  for (const rawLine of uncommented.split(/\r?\n/)) {
    const pkg = extractPythonPackageNameFromSpec(rawLine);
    if (pkg) {
      packageNames.add(pkg);
    }
  }
  return mapPackageNamesToTags(packageNames, PYTHON_PACKAGE_RULES, normalizePythonPackageName);
};

const extractRustTagsFromCargoToml = (cargoText: string): string[] => {
  const uncommented = stripHashCommentsPerLine(cargoText);
  const crateNames = new Set<string>();
  let section = "";

  const isRustDependencySection = (sec: string): boolean =>
    sec === "dependencies" ||
    sec === "dev-dependencies" ||
    sec === "build-dependencies" ||
    /^target\.[^.]+\.(?:dev-|build-)?dependencies$/.test(sec);

  for (const rawLine of uncommented.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch?.[1]) {
      section = sectionMatch[1].trim().toLowerCase();
      continue;
    }
    if (!isRustDependencySection(section)) {
      continue;
    }
    const kvMatch = /^([a-zA-Z0-9_-]+)\s*=/.exec(line);
    if (kvMatch?.[1]) {
      crateNames.add(kvMatch[1].toLowerCase());
    }
  }

  return mapPackageNamesToTags(crateNames, RUST_CRATE_RULES);
};

const extractTechTagsFromManifestPattern = (
  manifestText: string,
  rules: ReadonlyArray<readonly [string, string]>,
  commentStyle: "hash" | "slash" = "hash",
): string[] => {
  const uncommented =
    commentStyle === "hash"
      ? stripHashCommentsPerLine(manifestText)
      : stripSlashCommentsPerLine(manifestText);
  const lower = uncommented.toLowerCase();
  const detected: string[] = [];
  for (const [needle, tag] of rules) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?:^|[^a-z0-9_.-])${escaped}(?:$|[^a-z0-9_.-])`, "i");
    if (pattern.test(lower)) {
      detected.push(tag);
    }
  }
  return mergePostTags(detected, [], MAX_AUTO_EXTRACTED_TAGS);
};

interface ManifestFileReadResult {
  text: string | null;
  failed: boolean;
}

const encodeGitHubContentPath = (filePath: string): string =>
  filePath.split("/").map(encodeURIComponent).join("/");

const fetchRepositoryManifestFileText = async (
  repo: ParsedGitHubRepo,
  filePath: string,
  options: ExtractionRuntimeOptions,
): Promise<ManifestFileReadResult> => {
  try {
    const rawJson = await fetchGitHubApiJson(
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/contents/${encodeGitHubContentPath(filePath)}`,
      options,
      GITHUB_REPO_CONTENT_MAX_BYTES,
    );
    const decoded = decodeGitHubFileContentPayload(rawJson);
    if (decoded === null) {
      return { text: null, failed: true };
    }
    return {
      text: decoded,
      failed: false,
    };
  } catch (error: unknown) {
    if (error instanceof SsrfGuardError && error.statusCode === 404) {
      return { text: null, failed: false };
    }
    return { text: null, failed: true };
  }
};

const FRONTEND_TEMPLATE_LANGUAGES = new Set(["html", "javascript", "typescript", "css"]);
const MAX_TEMPLATE_HTML_FILES = 4;

const stripJinjaComments = (html: string): string => html.replace(/\{#[\s\S]*?#\}/g, "");

const extractTechTagsFromRepoHtmlText = async (htmlText: string): Promise<string[]> => {
  const uncommentedHtml = stripHtmlComments(stripJinjaComments(htmlText));
  const collected = await collectHtmlMetadata(uncommentedHtml);
  return detectTechTagsFromWebSignals(
    "https://repo.invalid/",
    {},
    uncommentedHtml,
    collected,
    MAX_AUTO_EXTRACTED_TAGS,
  );
};

const fetchPythonManifestTechTags = async (
  repo: ParsedGitHubRepo,
  options: ExtractionRuntimeOptions,
): Promise<{ tags: string[]; failed: boolean }> => {
  const pyproject = await fetchRepositoryManifestFileText(repo, "pyproject.toml", options);
  if (pyproject.failed) {
    return { tags: [], failed: true };
  }
  let pyprojectTags: string[] = [];
  if (pyproject.text !== null) {
    const parsedPyproject = extractPythonDependenciesFromPyproject(pyproject.text);
    if (parsedPyproject.hasRuntimeDependencies) {
      return {
        tags: parsedPyproject.tags,
        failed: false,
      };
    }
    pyprojectTags = parsedPyproject.tags;
  }
  const requirements = await fetchRepositoryManifestFileText(repo, "requirements.txt", options);
  if (requirements.failed) {
    return { tags: pyprojectTags, failed: true };
  }
  const requirementTags =
    requirements.text !== null ? extractPythonTagsFromRequirementsText(requirements.text) : [];
  return {
    tags: mergePostTags(requirementTags, pyprojectTags, MAX_AUTO_EXTRACTED_TAGS),
    failed: false,
  };
};

const fetchTemplatesHtmlTechTags = async (
  repo: ParsedGitHubRepo,
  options: ExtractionRuntimeOptions,
): Promise<{ tags: string[]; failed: boolean }> => {
  let rawListing: unknown;
  try {
    rawListing = await fetchGitHubApiJson(
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/contents/templates`,
      options,
      GITHUB_REPO_CONTENT_MAX_BYTES,
    );
  } catch (error: unknown) {
    if (error instanceof SsrfGuardError && error.statusCode === 404) {
      return { tags: [], failed: false };
    }
    return { tags: [], failed: true };
  }

  if (!Array.isArray(rawListing)) {
    return { tags: [], failed: false };
  }

  const htmlEntries = rawListing
    .filter(
      (entry): entry is { type: string; name: string; path: string } =>
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        (entry as { type?: unknown }).type === "file" &&
        typeof (entry as { name?: unknown }).name === "string" &&
        typeof (entry as { path?: unknown }).path === "string" &&
        /\.html?$/i.test((entry as { name: string }).name),
    )
    .sort((a, b) => {
      const aIsIndex = /^index\.html?$/i.test(a.name) ? 0 : 1;
      const bIsIndex = /^index\.html?$/i.test(b.name) ? 0 : 1;
      if (aIsIndex !== bIsIndex) {
        return aIsIndex - bIsIndex;
      }
      return a.name.localeCompare(b.name);
    })
    .slice(0, MAX_TEMPLATE_HTML_FILES);

  if (htmlEntries.length === 0) {
    return { tags: [], failed: false };
  }

  const fileResults = await Promise.all(
    htmlEntries.map((entry) => fetchRepositoryManifestFileText(repo, entry.path, options)),
  );
  const extractedTagLists = await Promise.all(
    fileResults
      .filter((result): result is { text: string; failed: boolean } => result.text !== null)
      .map((result) => extractTechTagsFromRepoHtmlText(result.text)),
  );

  return {
    tags: mergePostTags(extractedTagLists.flat(), [], MAX_AUTO_EXTRACTED_TAGS),
    failed: fileResults.some((result) => result.failed),
  };
};

const fetchRepositoryManifestTechTags = async (
  repo: ParsedGitHubRepo,
  primaryLanguage: string | null,
  options: ExtractionRuntimeOptions,
): Promise<{ tags: string[]; failed: boolean }> => {
  const langLower = primaryLanguage?.toLowerCase() ?? "";

  if (langLower === "python") {
    return fetchPythonManifestTechTags(repo, options);
  }

  if (langLower === "rust") {
    const cargoToml = await fetchRepositoryManifestFileText(repo, "Cargo.toml", options);
    return {
      tags: cargoToml.text !== null ? extractRustTagsFromCargoToml(cargoToml.text) : [],
      failed: cargoToml.failed,
    };
  }

  if (langLower === "go") {
    const goMod = await fetchRepositoryManifestFileText(repo, "go.mod", options);
    return {
      tags:
        goMod.text !== null
          ? extractTechTagsFromManifestPattern(goMod.text, GO_MODULE_RULES, "slash")
          : [],
      failed: goMod.failed,
    };
  }

  const packageJson = await fetchRepositoryManifestFileText(repo, "package.json", options);
  if (packageJson.failed) {
    return { tags: [], failed: true };
  }
  const pkgResult =
    packageJson.text !== null
      ? parsePackageJsonTechTags(packageJson.text)
      : { tags: [] as string[], failed: false };
  if (pkgResult.failed) {
    return { tags: [], failed: true };
  }

  // HTML/JS 系リポジトリでは package.json の抽出結果に加えてルート index.html の CDN スクリプト参照も統合する
  const supportsIndexHtmlInspection =
    langLower === "" ||
    langLower === "javascript" ||
    langLower === "typescript" ||
    langLower === "html" ||
    langLower === "css";
  if (!supportsIndexHtmlInspection) {
    return pkgResult;
  }

  const indexHtml = await fetchRepositoryManifestFileText(repo, "index.html", options);
  if (indexHtml.failed) {
    return {
      tags: pkgResult.tags,
      failed: true,
    };
  }
  if (indexHtml.text === null) {
    return pkgResult;
  }

  const htmlTags = await extractTechTagsFromRepoHtmlText(indexHtml.text);
  return {
    tags: mergePostTags(pkgResult.tags, htmlTags, MAX_AUTO_EXTRACTED_TAGS),
    failed: false,
  };
};

const loadAuthorGitHubRepositories = async (
  rawUsername: string,
  options: ExtractionRuntimeOptions,
): Promise<AuthorGitHubRepository[]> => {
  const parsedUsername = githubUsernameSchema.safeParse(rawUsername);
  if (!parsedUsername.success || RESERVED_GITHUB_OWNERS.has(parsedUsername.data.toLowerCase())) {
    return [];
  }
  const username = parsedUsername.data;
  const rawRepos = await fetchGitHubApiJson(
    `/users/${encodeURIComponent(username)}/repos?type=owner&sort=updated&per_page=${GITHUB_USER_REPOS_PER_PAGE}`,
    options,
    GITHUB_USER_REPOS_MAX_BYTES,
  );
  return parseAuthorRepositoriesPayload(rawRepos, username);
};

const readMatchedAuthorRepositoryTechTags = async (
  matchedRepo: AuthorGitHubRepository,
  webHostingTags: readonly string[],
  options: ExtractionRuntimeOptions,
  maxTags: number,
): Promise<{ tags: string[]; partialFailure: boolean }> => {
  const repoRef: ParsedGitHubRepo = { owner: matchedRepo.owner, repo: matchedRepo.name };
  const [languagesResult, manifestResult] = await Promise.all([
    fetchGitHubRepositoryLanguages(repoRef, options, undefined, true)
      .then((tags) => ({ tags, failed: false }))
      .catch(() => ({
        tags: matchedRepo.language ? mergePostTags([matchedRepo.language], [], maxTags) : [],
        failed: true,
      })),
    fetchRepositoryManifestTechTags(repoRef, matchedRepo.language, options),
  ]);

  let languages = languagesResult.tags;
  if (languages.length === 0 && matchedRepo.language) {
    languages = mergePostTags([matchedRepo.language], [], maxTags);
  }

  const primaryLangLower = matchedRepo.language?.toLowerCase() ?? "";
  const hasPythonLanguage = languages.some((lang) => lang.toLowerCase() === "python");
  const hasFrontendTemplateLanguage = languages.some((lang) =>
    FRONTEND_TEMPLATE_LANGUAGES.has(lang.toLowerCase()),
  );
  // 言語一覧が6件以上でもPythonを判定し、ルート index.html の有無に関わらず Python 混在時は templates/*.html も確認する
  const [extraPythonResult, extraTemplatesResult] = await Promise.all([
    primaryLangLower !== "python" && hasPythonLanguage
      ? fetchPythonManifestTechTags(repoRef, options)
      : Promise.resolve(null),
    hasPythonLanguage && hasFrontendTemplateLanguage
      ? fetchTemplatesHtmlTechTags(repoRef, options)
      : Promise.resolve(null),
  ]);

  const combinedManifestTags = mergePostTags(
    [
      ...manifestResult.tags,
      ...(extraPythonResult?.tags ?? []),
      ...(extraTemplatesResult?.tags ?? []),
    ],
    [],
    MAX_AUTO_EXTRACTED_TAGS,
  );
  const topicTags = normalizeGitHubTopicsToTechTags(matchedRepo.topics);

  const urlPrimaryTechTags = webHostingTags.filter((tag) => tag === "p5.js");
  const remainingWebHostingTags = webHostingTags.filter((tag) => tag !== "p5.js");

  // URLから確定した主要技術・主要言語・フレームワーク/ライブラリ・トピック・ホスティングタグを優先して並べる
  const prioritized = mergePostTags(
    [
      ...urlPrimaryTechTags,
      ...languages.slice(0, 1),
      ...combinedManifestTags,
      ...topicTags,
      ...remainingWebHostingTags,
      ...languages.slice(1),
    ],
    [],
    maxTags,
  );
  return {
    tags: prioritized,
    partialFailure:
      languagesResult.failed ||
      manifestResult.failed ||
      Boolean(extraPythonResult?.failed) ||
      Boolean(extraTemplatesResult?.failed),
  };
};

const fetchAuthorRepositoryTechTags = async (
  targetUrl: string,
  username: string,
  webHostingTags: readonly string[],
  options: ExtractionRuntimeOptions,
  maxTags: number,
): Promise<{ matched: boolean; tags: string[]; partialFailure: boolean }> => {
  const repos = await loadAuthorGitHubRepositories(username, options);
  const repo = findMatchingAuthorRepository(targetUrl, repos);
  if (!repo) return { matched: false, tags: [], partialFailure: false };
  return {
    matched: true,
    ...(await readMatchedAuthorRepositoryTechTags(repo, webHostingTags, options, maxTags)),
  };
};

/**
 * プロフィール変更時は GitHub だけを参照する。リポジトリ一覧の取得を共有し、
 * 登録済み作品への一括反映では名前の類似を使わず、homepage が一意に一致した非 fork のみ扱う。
 */
export const createAuthorRepositoryTagLookup = async (
  username: string,
  options: Pick<ExtractMetadataOptions, "fetchFn" | "githubToken"> & { deadlineMs: number },
): Promise<(url: string) => Promise<string[]>> => {
  const repos = await loadAuthorGitHubRepositories(username, options);
  const byHomepage = new Map<string, AuthorGitHubRepository[]>();
  const owner = username.toLowerCase();
  for (const repo of repos) {
    if (repo.fork || repo.owner.toLowerCase() !== owner || !repo.homepage) continue;
    const homepage = normalizeComparableUrl(repo.homepage);
    if (!homepage) continue;
    const candidates = byHomepage.get(homepage.full) ?? [];
    candidates.push(repo);
    byHomepage.set(homepage.full, candidates);
  }

  return async (url) => {
    const target = normalizeComparableUrl(url);
    const candidates = target ? byHomepage.get(target.full) : undefined;
    const repo = candidates?.length === 1 ? candidates[0] : undefined;
    if (!repo) return [];

    const result = await readMatchedAuthorRepositoryTechTags(
      repo,
      [],
      options,
      MAX_AUTO_EXTRACTED_TAGS,
    );
    return result.partialFailure ? [] : result.tags;
  };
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
  options: Pick<ExtractMetadataOptions, "allowedWebHosts" | "allowPublicWebFetch">,
): boolean => {
  const hasExplicitAllowlist = Boolean(
    options.allowedWebHosts && options.allowedWebHosts.length > 0,
  );
  if (!hasExplicitAllowlist && !options.allowPublicWebFetch) {
    return false;
  }
  try {
    validateSafeExternalUrl(
      rawUrl,
      hasExplicitAllowlist
        ? {
            allowedHosts: options.allowedWebHosts,
            allowedProtocols: ["https:"],
          }
        : {
            skipAllowlistCheck: true,
            allowUserManagedSubdomains: true,
            allowedProtocols: ["https:"],
          },
    );
    return true;
  } catch {
    return false;
  }
};

const buildUrlOnlyWebMetadata = (rawUrl: string, maxTags: number): ExtractedMetadata => {
  let urlOnlyTags: string[];
  try {
    validateSafeExternalUrl(rawUrl, {
      skipAllowlistCheck: true,
      allowUserManagedSubdomains: true,
      allowedProtocols: ["http:", "https:"],
    });
    urlOnlyTags = detectTechTagsFromWebSignals(rawUrl, {}, "", emptyHtmlCollectedMetadata, maxTags);
  } catch {
    urlOnlyTags = [];
  }
  return {
    tags: urlOnlyTags,
    ogpImageUrl: null,
    preserveExistingAutoTags: true,
    preserveExistingOgp: true,
  };
};

/**
 * 作品 URL から公開メタデータ（GitHub 使用言語タグ、許可ホスト・公開 HTTPS サイトの OGP 画像・技術タグ、および URL 由来のホスティングタグ）を抽出する。
 *
 * ※ 一般 HTTPS サイトへのアクセス（allowPublicWebFetch）時は SSRF ガード（HTTPS 限定・プライベート IP/ローカルホスト禁止・
 *    リダイレクト再検証・64KB 上限・タイムアウト、Node.js 時は接続先 IP 固定）を適用する。
 */
export const extractMetadataFromUrl = async (
  rawUrl: string,
  options: ExtractMetadataOptions = {},
): Promise<ExtractedMetadata> => {
  const maxTags = Math.max(0, options.maxTags ?? MAX_AUTO_EXTRACTED_TAGS);
  const totalBudgetMs =
    options.totalTimeoutMs ?? Math.max(DEFAULT_TOTAL_EXTRACTION_TIMEOUT_MS, options.timeoutMs ?? 0);
  const runtimeOptions: ExtractionRuntimeOptions = {
    ...options,
    deadlineMs: Date.now() + Math.max(1, totalBudgetMs),
  };

  const parsedRepo = parseGitHubRepositoryUrl(rawUrl);
  if (parsedRepo) {
    const extractedTags = await fetchGitHubRepositoryLanguages(parsedRepo, runtimeOptions, maxTags);
    return {
      tags: extractedTags,
      ogpImageUrl: null,
    };
  }

  let webMetadata: ExtractedMetadata;
  const hasExplicitAllowlist = Boolean(
    options.allowedWebHosts && options.allowedWebHosts.length > 0,
  );
  const htmlFetched = canFetchWebHost(rawUrl, options);
  if (htmlFetched) {
    try {
      const response = await safeFetchExternalResource(
        rawUrl,
        hasExplicitAllowlist
          ? {
              allowedHosts: options.allowedWebHosts,
              allowedProtocols: ["https:"],
              allowedContentTypes: ["text/html", "application/xhtml+xml"],
              truncateOnMaxBytes: true,
              timeoutMs: resolveEffectiveTimeoutMs(runtimeOptions),
              maxBytes: options.maxBytes,
              headers: {
                Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
                "User-Agent": "LoGeek-Gallery-Metadata/1.0",
              },
              fetchFn: options.fetchFn,
            }
          : {
              skipAllowlistCheck: true,
              allowUserManagedSubdomains: true,
              allowedProtocols: ["https:"],
              enforcePublicDns: true,
              resolveDnsIps: options.resolveDnsIps,
              allowedContentTypes: ["text/html", "application/xhtml+xml"],
              truncateOnMaxBytes: true,
              timeoutMs: resolveEffectiveTimeoutMs(runtimeOptions),
              maxBytes: options.maxBytes,
              headers: {
                Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
                "User-Agent": "LoGeek-Gallery-Metadata/1.0",
              },
              fetchFn: options.fetchFn,
            },
      );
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
    } catch (error: unknown) {
      if (hasExplicitAllowlist) {
        throw error;
      }
      // 一般公開サイトの取得失敗時は、URL から判定可能なホスティングタグと既存 OGP/タグを維持して後続の GitHub 解析へ進む
      webMetadata = buildUrlOnlyWebMetadata(rawUrl, maxTags);
    }
  } else {
    // HTML 未取得の URL からは URL 自体で確実に判別できるホスティングタグのみ抽出する
    webMetadata = buildUrlOnlyWebMetadata(rawUrl, maxTags);
  }

  const ghPagesRepo = parseGitHubPagesUrl(rawUrl);
  if (ghPagesRepo && maxTags > 0) {
    try {
      const ghLanguages = await fetchGitHubRepositoryLanguages(
        ghPagesRepo,
        runtimeOptions,
        maxTags,
      );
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

  if (options.authorGithubUsername && maxTags > 0) {
    try {
      const authorRepoResult = await fetchAuthorRepositoryTechTags(
        rawUrl,
        options.authorGithubUsername,
        webMetadata.tags,
        runtimeOptions,
        maxTags,
      );
      if (authorRepoResult.matched) {
        const shouldPreserveAutoTags =
          authorRepoResult.partialFailure ||
          (htmlFetched && webMetadata.preserveExistingAutoTags === true);
        return {
          tags: authorRepoResult.tags,
          ogpImageUrl: webMetadata.ogpImageUrl,
          ...(webMetadata.preserveExistingOgp ? { preserveExistingOgp: true } : {}),
          ...(shouldPreserveAutoTags ? { preserveExistingAutoTags: true } : {}),
        };
      }
    } catch {
      // GitHub ユーザーリポジトリ探索が失敗した場合も投稿・既存タグを壊さずホスティングタグへフォールバックする
      return {
        ...webMetadata,
        preserveExistingAutoTags: true,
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

import type { CreatePostInput, UpdatePostInput } from "@logeek/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../db/client";
import { postIdempotencyKeys, postTags, posts, tags } from "../db/schema";
import { computeCreatePostRequestHash } from "../utils/idempotency";
import {
  extractMetadataFromUrl,
  extractMetadataSafely,
  mergePostTags,
  parseGitHubPagesUrl,
  parseGitHubRepositoryUrl,
} from "./metadata-extractor";
import { createPost, createPostWithIdempotency, updatePost } from "./post-write-service";

const SAMPLE_POST_ID = "550e8400-e29b-41d4-a716-446655440001";
const SAMPLE_OWNER_ID = "123456789012345678";
const FIXED_NOW = new Date("2026-12-12T08:00:00.000Z");

describe("parseGitHubRepositoryUrl", () => {
  it("GitHub リポジトリ URL から owner / repo を抽出する", () => {
    expect(parseGitHubRepositoryUrl("https://github.com/logeek/gallery")).toEqual({
      owner: "logeek",
      repo: "gallery",
    });
    expect(parseGitHubRepositoryUrl("https://www.github.com/logeek/gallery.git")).toEqual({
      owner: "logeek",
      repo: "gallery",
    });
    expect(
      parseGitHubRepositoryUrl("https://github.com/logeek/gallery/tree/main/apps/backend"),
    ).toEqual({
      owner: "logeek",
      repo: "gallery",
    });
  });

  it("GitHub 以外の URL や予約パス・不正パスでは null を返す", () => {
    expect(parseGitHubRepositoryUrl("https://example.com/logeek/gallery")).toBeNull();
    expect(parseGitHubRepositoryUrl("https://github.com/settings/profile")).toBeNull();
    expect(parseGitHubRepositoryUrl("https://github.com/logeek")).toBeNull();
    expect(parseGitHubRepositoryUrl("http://127.0.0.1/logeek/gallery")).toBeNull();
  });
});

describe("mergePostTags", () => {
  it("手動タグを優先し、大文字小文字を区別せず重複除外して最大10件に収める", () => {
    const merged = mergePostTags(
      ["TypeScript", "Hono"],
      ["typescript", "React", "Go", "CSS", "Shell", "Dockerfile", "Rust", "SQL", "HTML", "Lua"],
    );

    expect(merged).toHaveLength(10);
    expect(merged.slice(0, 3)).toEqual(["TypeScript", "Hono", "React"]);
    expect(merged.filter((tag) => tag.toLowerCase() === "typescript")).toHaveLength(1);
  });
});

describe("extractMetadataFromUrl / extractMetadataSafely", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GitHub リポジトリの使用言語比率上位から技術タグを生成し、トークンは api.github.com のみに送る", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          CSS: 1200,
          TypeScript: 48000,
          JavaScript: 3500,
          HTML: 800,
          Shell: 500,
          Dockerfile: 300,
          IgnoredEmpty: 0,
          ExtremelyLongLanguageNameExceedingThirtyCharacters: 999999,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const extracted = await extractMetadataFromUrl("https://github.com/logeek/gallery", {
      githubToken: "ghp_dummy_token_value",
      fetchFn,
    });

    expect(extracted).toEqual({
      tags: ["TypeScript", "JavaScript", "CSS", "HTML", "Shell"],
      ogpImageUrl: null,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[0]).toBe(
      "https://api.github.com/repos/logeek/gallery/languages",
    );
    const headers = new Headers(fetchFn.mock.calls[0]?.[1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer ghp_dummy_token_value");
  });

  it("一般の未許可 URL・ユーザー管理サブドメイン・予約ドメインには外部取得を行わず、安全な URL 判定のみ行う", async () => {
    const fetchFn = vi.fn<typeof fetch>();

    expect(
      await extractMetadataSafely("https://example.com/my-app", {
        fetchFn,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    expect(
      await extractMetadataFromUrl("https://unlisted.logeek.dev/app", {
        fetchFn,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    expect(
      await extractMetadataFromUrl("https://my-app.vercel.app/projects/1", {
        allowedWebHosts: ["my-app.vercel.app"],
        fetchFn,
      }),
    ).toEqual({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    expect(
      await extractMetadataFromUrl("https://docs-site.pages.dev/", {
        fetchFn,
      }),
    ).toEqual({
      tags: ["Cloudflare Pages"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("明示許可された Web ホスト（allowedWebHosts）からは OGP 画像と技術タグを抽出し、コメントアウト内の偽 OGP・技術タグは除外する", async () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <!-- <meta property="og:image" content="https://cdn.logeek.dev/commented.png" /> -->
          <!-- <script src="/_nuxt/commented.js"></script> -->
          <meta property="og:image" content="/og-image.png?v=1&amp;size=lg" />
          <script src="/_next/static/chunks/main.js"></script>
        </head>
        <body><script id="__NEXT_DATA__" type="application/json">{}</script></body>
      </html>
    `;
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Vercel-Id": "hnd1::12345",
        },
      }),
    );

    const extracted = await extractMetadataFromUrl("https://showcase.logeek.dev/projects/1", {
      allowedWebHosts: ["showcase.logeek.dev"],
      fetchFn,
    });

    expect(extracted).toEqual({
      tags: ["Next.js", "Vercel"],
      ogpImageUrl: "https://showcase.logeek.dev/og-image.png?v=1&size=lg",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("許可された Web ホストで Streamlit / Astro / Vite+Netlify の特徴を判定し、危険な og:image URL をスキップする", async () => {
    const streamlitFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `<html><head><meta name="twitter:image" content="http://127.0.0.1/secret.png" /><title>Streamlit</title></head><body><div class="st-emotion-cache"></div></body></html>`,
        {
          status: 200,
          headers: {
            "Content-Type": "text/html",
            "X-Render-Origin-Server": "render",
          },
        },
      ),
    );
    expect(
      await extractMetadataFromUrl("https://ai.logeek.dev/", {
        allowedWebHosts: ["ai.logeek.dev"],
        fetchFn: streamlitFetch,
      }),
    ).toEqual({
      tags: ["Streamlit", "Python", "Render"],
      ogpImageUrl: null,
    });

    const astroFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `<html><head><meta name="generator" content="Astro v5.0.0" /><meta property="og:image" content="https://cdn.logeek.dev/astro.png" /><script type="module" src="/assets/hoisted-123.js"></script></head><body><astro-island></astro-island></body></html>`,
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      ),
    );
    expect(
      await extractMetadataFromUrl("https://astro.logeek.dev/", {
        allowedWebHosts: ["astro.logeek.dev"],
        fetchFn: astroFetch,
      }),
    ).toEqual({
      tags: ["Astro"],
      ogpImageUrl: "https://cdn.logeek.dev/astro.png",
    });

    const viteNetlifyFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `<html><head><script type="module" crossorigin src="/assets/index-deadbeef.js"></script></head><body><div id="root"></div></body></html>`,
        {
          status: 200,
          headers: {
            "Content-Type": "text/html",
            "X-Nf-Request-Id": "req-1",
          },
        },
      ),
    );
    expect(
      await extractMetadataFromUrl("https://vite.logeek.dev/", {
        allowedWebHosts: ["vite.logeek.dev"],
        fetchFn: viteNetlifyFetch,
      }),
    ).toEqual({
      tags: ["Vite", "Netlify"],
      ogpImageUrl: null,
    });

    const multiOgpFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `<html><head><meta property="og:image" content="http://127.0.0.1/blocked.png" /><meta property="og:image" content="https://cdn.logeek.dev/fallback.png" /><script src="/_next/static/app.js"></script></head></html>`,
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      ),
    );
    expect(
      await extractMetadataFromUrl("https://showcase.logeek.dev/", {
        allowedWebHosts: ["showcase.logeek.dev"],
        fetchFn: multiOgpFetch,
        maxTags: 0,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: "https://cdn.logeek.dev/fallback.png",
    });
  });

  it("GitHub Pages URL では api.github.com のみを使って言語タグと GitHub Pages タグを統合し、API 失敗時は部分失敗フラグを返す", async () => {
    expect(parseGitHubPagesUrl("https://alice.github.io/my-game/")).toEqual({
      owner: "alice",
      repo: "my-game",
    });
    expect(parseGitHubPagesUrl("https://alice.github.io/")).toEqual({
      owner: "alice",
      repo: "alice.github.io",
    });

    const fetchOk = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ "C#": 24000, HLSL: 3000 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const extracted = await extractMetadataFromUrl("https://alice.github.io/my-game/", {
      fetchFn: fetchOk,
    });

    expect(fetchOk).toHaveBeenCalledTimes(1);
    expect(fetchOk.mock.calls[0]?.[0]).toBe("https://api.github.com/repos/alice/my-game/languages");
    expect(extracted).toEqual({
      tags: ["C#", "HLSL", "GitHub Pages"],
      ogpImageUrl: null,
      preserveExistingOgp: true,
    });

    const fetchFail = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response("Service Unavailable", {
        status: 503,
      }),
    );
    expect(
      await extractMetadataFromUrl("https://alice.github.io/my-game/", {
        fetchFn: fetchFail,
      }),
    ).toEqual({
      tags: ["GitHub Pages"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("HTMLRewriter が存在する Workers 環境では許可ホストに対して HTMLRewriter 経路で OGP と generator/script を抽出する", async () => {
    const originalHtmlRewriter = (globalThis as Record<string, unknown>).HTMLRewriter;
    const handlers: Array<{
      selector: string;
      handler: { element?: (el: { getAttribute: (name: string) => string | null }) => void };
    }> = [];

    class MockHTMLRewriter {
      on(
        selector: string,
        handler: { element?: (el: { getAttribute: (name: string) => string | null }) => void },
      ) {
        handlers.push({ selector, handler });
        return this;
      }

      transform(response: Response): Response {
        for (const entry of handlers) {
          if (entry.selector === "meta") {
            entry.handler.element?.({
              getAttribute: (name: string) =>
                name === "property"
                  ? "og:image"
                  : name === "content"
                    ? "https://cdn.logeek.dev/workers-og.png"
                    : null,
            });
            entry.handler.element?.({
              getAttribute: (name: string) =>
                name === "name" ? "generator" : name === "content" ? "VitePress 1.5" : null,
            });
          } else if (entry.selector === "script[src]") {
            entry.handler.element?.({
              getAttribute: (name: string) => (name === "src" ? "/assets/app-123.js" : null),
            });
          }
        }
        return response;
      }
    }

    (globalThis as Record<string, unknown>).HTMLRewriter = MockHTMLRewriter;
    try {
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
        new Response("<html></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      );
      const extracted = await extractMetadataFromUrl("https://docs.logeek.dev/", {
        allowedWebHosts: ["docs.logeek.dev"],
        fetchFn,
      });
      expect(extracted).toEqual({
        tags: ["VitePress"],
        ogpImageUrl: "https://cdn.logeek.dev/workers-og.png",
      });
    } finally {
      (globalThis as Record<string, unknown>).HTMLRewriter = originalHtmlRewriter;
    }
  });

  it("Vite と Godot は誤検知しやすい汎用パターンを除外し、固有シグナルのみ検出する", async () => {
    // 記事本文に Godot や new Engine( が登場し、汎用 /assets/app.js を読み込むだけでは誤検知しない
    const blogHtml = `
      <html>
        <head>
          <script type="module" src="/assets/app.js"></script>
        </head>
        <body>
          <article>Godot の解説記事: サンプルでは new Engine() を呼び出します。</article>
        </body>
      </html>
    `;
    const blogFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(blogHtml, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    expect(
      await extractMetadataFromUrl("https://blog.logeek.dev/godot-intro", {
        allowedWebHosts: ["blog.logeek.dev"],
        fetchFn: blogFetch,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: null,
    });

    // 実際の Godot Web Export (GODOT_CONFIG) は正しく検出する
    const godotHtml = `
      <html>
        <head><script src="index.js"></script></head>
        <body>
          <script>const GODOT_CONFIG = {}; const engine = new Engine(GODOT_CONFIG);</script>
        </body>
      </html>
    `;
    const godotFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(godotHtml, {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    expect(
      await extractMetadataFromUrl("https://game.logeek.dev/", {
        allowedWebHosts: ["game.logeek.dev"],
        fetchFn: godotFetch,
      }),
    ).toEqual({
      tags: ["Godot"],
      ogpImageUrl: null,
    });
  });

  it("GitHub API の障害・不正 JSON・タイムアウト時も例外を投げず空結果にフォールバックし、トークンをログに出さない", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("token=ghp_super_secret_should_not_leak"))
      .mockResolvedValueOnce(
        new Response("not-json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const errFallback = await extractMetadataSafely("https://github.com/logeek/gallery", {
      githubToken: "ghp_super_secret_should_not_leak",
      fetchFn,
    });
    expect(errFallback).toEqual({ tags: [], ogpImageUrl: null });

    const jsonFallback = await extractMetadataSafely("https://github.com/logeek/gallery", {
      fetchFn,
    });
    expect(jsonFallback).toEqual({ tags: [], ogpImageUrl: null });

    const logged = JSON.stringify(warnSpy.mock.calls);
    expect(logged).not.toContain("ghp_super_secret_should_not_leak");
  });
});

const extractStringParams = (condition: unknown): string[] => {
  const params: string[] = [];
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") {
      return;
    }
    if ("queryChunks" in node && Array.isArray((node as { queryChunks: unknown[] }).queryChunks)) {
      for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
        visit(chunk);
      }
      return;
    }
    if ("value" in node) {
      const val = (node as { value: unknown }).value;
      if (typeof val === "string") {
        params.push(val);
      }
    }
  };
  visit(condition);
  return params;
};

interface FakePostTagEntry {
  postId: string;
  tagId: string;
  source: "manual" | "auto";
}

const createMinimalWriteFakeDb = (initial?: {
  url?: string;
  ogpImageUrl?: string | null;
  tags?: Array<{ name: string; source: "manual" | "auto" }>;
}) => {
  const postStore = new Map<
    string,
    {
      id: string;
      title: string;
      url: string;
      comment: string;
      status: "wip" | "published";
      ogpImageUrl: string | null;
      authorDiscordId: string;
      tagVersion: number;
      createdAt: Date;
      updatedAt: Date;
    }
  >();
  if (initial) {
    postStore.set(SAMPLE_POST_ID, {
      id: SAMPLE_POST_ID,
      title: "既存作品",
      url: initial.url ?? "https://example.com/old",
      comment: "",
      status: "wip",
      ogpImageUrl: initial.ogpImageUrl ?? null,
      authorDiscordId: SAMPLE_OWNER_ID,
      tagVersion: 1,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    });
  }

  let tagSeq = 0;
  const tagMap = new Map<string, string>();
  let postTagRows: FakePostTagEntry[] = [];
  for (const initialTag of initial?.tags ?? []) {
    tagSeq += 1;
    const tagId = `tag-${tagSeq}`;
    tagMap.set(initialTag.name, tagId);
    postTagRows.push({
      postId: SAMPLE_POST_ID,
      tagId,
      source: initialTag.source,
    });
  }

  const idempotencyRecords = new Map<
    string,
    {
      key: string;
      requestHash: string;
      postId: string | null;
      responsePayload: unknown;
    }
  >();

  let transactionStarted = false;
  let extractedCalledInsideTx = false;
  let commitCount = 0;

  const db = {
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      transactionStarted = true;
      try {
        const tx = {
          insert: (table: unknown) => ({
            values: (values: unknown) => {
              if (table === posts) {
                const v = values as Record<string, unknown>;
                const row = {
                  id: SAMPLE_POST_ID,
                  title: v.title as string,
                  url: v.url as string,
                  comment: (v.comment as string) ?? "",
                  status: (v.status as "wip" | "published") ?? "wip",
                  ogpImageUrl: (v.ogpImageUrl as string | null) ?? null,
                  authorDiscordId: v.authorDiscordId as string,
                  tagVersion: 1,
                  createdAt: FIXED_NOW,
                  updatedAt: FIXED_NOW,
                };
                postStore.set(row.id, row);
                return { returning: async () => [row] };
              }
              if (table === tags) {
                const tagValues = Array.isArray(values) ? values : [values];
                for (const item of tagValues as Array<{ name: string }>) {
                  if (!tagMap.has(item.name)) {
                    tagSeq += 1;
                    tagMap.set(item.name, `tag-${tagSeq}`);
                  }
                }
                return { onConflictDoNothing: async () => {} };
              }
              if (table === postTags) {
                const rows = values as Array<{
                  postId: string;
                  tagId: string;
                  source?: "manual" | "auto";
                }>;
                for (const row of rows) {
                  if (
                    !postTagRows.some(
                      (existing) => existing.postId === row.postId && existing.tagId === row.tagId,
                    )
                  ) {
                    postTagRows.push({
                      postId: row.postId,
                      tagId: row.tagId,
                      source: row.source ?? "manual",
                    });
                  }
                }
                return { onConflictDoNothing: async () => {} };
              }
              if (table === postIdempotencyKeys) {
                const rec = values as { key: string; requestHash: string };
                const exists = idempotencyRecords.has(rec.key);
                if (!exists) {
                  idempotencyRecords.set(rec.key, {
                    key: rec.key,
                    requestHash: rec.requestHash,
                    postId: null,
                    responsePayload: null,
                  });
                }
                return {
                  onConflictDoNothing: () => ({
                    returning: async () => (exists ? [] : [{ key: rec.key }]),
                  }),
                };
              }
              return {};
            },
          }),
          update: (table: unknown) => ({
            set: (values: Record<string, unknown>) => ({
              where: (condition: unknown) => ({
                returning: async () => {
                  if (table === postIdempotencyKeys) {
                    const [targetKey] = extractStringParams(condition);
                    const entry = targetKey
                      ? idempotencyRecords.get(targetKey)
                      : Array.from(idempotencyRecords.values())[0];
                    if (entry) {
                      if (values.postId !== undefined) {
                        entry.postId = values.postId as string;
                      }
                      if (values.responsePayload !== undefined) {
                        entry.responsePayload = values.responsePayload;
                      }
                      return [{ key: entry.key }];
                    }
                    return [];
                  }
                  if (table === posts) {
                    const [targetId] = extractStringParams(condition);
                    const existing = targetId ? postStore.get(targetId) : undefined;
                    if (!existing) {
                      return [];
                    }
                    const next = { ...existing, ...values };
                    postStore.set(existing.id, next);
                    return [next];
                  }
                  return [];
                },
              }),
            }),
          }),
          delete: (table: unknown) => ({
            where: async (condition: unknown) => {
              if (table !== postTags) {
                return;
              }
              const [targetPostId, targetSource] = extractStringParams(condition);
              postTagRows = postTagRows.filter((row) => {
                if (row.postId !== targetPostId) {
                  return true;
                }
                if (targetSource !== undefined) {
                  return row.source !== targetSource;
                }
                return false;
              });
            },
          }),
          select: () => ({
            from: (table: unknown) => {
              if (table === tags) {
                return {
                  where: async () =>
                    Array.from(tagMap.entries()).map(([name, id]) => ({ id, name })),
                };
              }
              if (table === postTags) {
                return {
                  innerJoin: () => ({
                    where: (condition: unknown) => ({
                      orderBy: async () => {
                        const [targetPostId] = extractStringParams(condition);
                        const nameById = new Map(
                          Array.from(tagMap.entries()).map(([name, id]) => [id, name]),
                        );
                        return postTagRows
                          .filter((row) => row.postId === targetPostId)
                          .map((row) => ({
                            name: nameById.get(row.tagId) ?? "",
                            source: row.source,
                          }))
                          .filter((row) => row.name.length > 0)
                          .sort((a, b) => a.name.localeCompare(b.name));
                      },
                    }),
                  }),
                };
              }
              if (table === postIdempotencyKeys) {
                return {
                  where: async (condition: unknown) => {
                    const [targetKey] = extractStringParams(condition);
                    const entry = targetKey ? idempotencyRecords.get(targetKey) : undefined;
                    return entry ? [entry] : [];
                  },
                };
              }
              if (table === posts) {
                return {
                  where: (condition: unknown) => ({
                    for: async () => {
                      const [targetPostId] = extractStringParams(condition);
                      const row = targetPostId ? postStore.get(targetPostId) : undefined;
                      return row ? [row] : [];
                    },
                  }),
                };
              }
              return { where: async () => [] };
            },
          }),
        };
        const res = await cb(tx);
        commitCount += 1;
        return res;
      } finally {
        transactionStarted = false;
      }
    },
  } as unknown as Database;

  const getAttachedTagsWithSource = () => {
    const nameById = new Map(Array.from(tagMap.entries()).map(([name, id]) => [id, name]));
    return postTagRows.map((row) => ({
      name: nameById.get(row.tagId) ?? "",
      source: row.source,
    }));
  };

  return {
    db,
    postStore,
    getAttachedTagsWithSource,
    getCommitCount: () => commitCount,
    markExtractorCalled: () => {
      if (transactionStarted) {
        extractedCalledInsideTx = true;
      }
    },
    wasExtractorCalledInsideTx: () => extractedCalledInsideTx,
  };
};

describe("post-write-service とメタデータ抽出連携", () => {
  it("createPostWithIdempotency で本体確定後にトランザクション外で抽出し、リプレイ時は外部取得を行わない", async () => {
    const fake = createMinimalWriteFakeDb();
    const input: CreatePostInput = {
      title: "GitHub 連携作品",
      url: "https://github.com/logeek/gallery",
      comment: "テスト",
      status: "published",
      tags: ["Hono"],
      authorDiscordId: SAMPLE_OWNER_ID,
    };
    const extractMetadata = vi.fn().mockImplementation(async () => {
      fake.markExtractorCalled();
      expect(fake.postStore.has(SAMPLE_POST_ID)).toBe(true);
      expect(fake.getCommitCount()).toBe(1);
      return { tags: ["TypeScript", "Hono"], ogpImageUrl: null };
    });

    const created = await createPostWithIdempotency(input, fake.db, {
      idempotencyKey: "interaction-123",
      now: () => FIXED_NOW,
      extractMetadata,
    });

    expect(fake.wasExtractorCalledInsideTx()).toBe(false);
    expect(created.replayed).toBe(false);
    // #47 の応答同一性維持のため、確定済み responsePayload・初回応答は手動タグのみを保持する
    expect(created.post.tags).toEqual(["Hono"]);
    expect(extractMetadata).toHaveBeenCalledTimes(1);
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "Hono", source: "manual" },
      { name: "TypeScript", source: "auto" },
    ]);
    // DB 上の posts.updatedAt は自動タグ追加時に更新される
    const savedRow = fake.postStore.get(SAMPLE_POST_ID);
    expect(savedRow?.updatedAt.getTime()).toBeGreaterThan(FIXED_NOW.getTime());

    // 同一キー再送時、抽出 API を呼ばず初回と完全に同一の確定済み応答を返す
    const replayed = await createPostWithIdempotency(input, fake.db, {
      idempotencyKey: "interaction-123",
      now: () => FIXED_NOW,
      extractMetadata,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.post).toEqual(created.post);
    expect(extractMetadata).toHaveBeenCalledTimes(1);
    expect(computeCreatePostRequestHash(input)).toBeTypeOf("string");
  });

  it("Idempotency-Key なしの createPost では自動タグ抽出結果と更新後 updatedAt を返す", async () => {
    const fake = createMinimalWriteFakeDb();
    const created = await createPost(
      {
        title: "GitHub 連携作品",
        url: "https://github.com/logeek/gallery",
        comment: "",
        status: "published",
        tags: ["React", "react"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn().mockResolvedValue({
          tags: ["TypeScript", "REACT"],
          ogpImageUrl: null,
        }),
      },
    );

    expect(created.tags).toEqual(["React", "TypeScript"]);
    expect(new Date(created.updatedAt).getTime()).toBeGreaterThan(
      new Date(created.createdAt).getTime(),
    );
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "React", source: "manual" },
      { name: "TypeScript", source: "auto" },
    ]);
  });

  it("外部 API 応答の遅延中に URL 変更または後続編集が確定した場合、古い自動抽出結果は保存されない", async () => {
    const fake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/initial-repo",
      tags: [{ name: "Manual", source: "manual" }],
    });

    let resolveDelayedOldUrl!: (value: { tags: string[]; ogpImageUrl: null }) => void;
    let markFirstExtractStarted!: () => void;
    const firstExtractStarted = new Promise<void>((resolve) => {
      markFirstExtractStarted = resolve;
    });
    const slowExtractForOldUrl = vi.fn(() => {
      markFirstExtractStarted();
      return new Promise<{ tags: string[]; ogpImageUrl: null }>((resolve) => {
        resolveDelayedOldUrl = resolve;
      });
    });
    const fastExtractForNewUrl = vi.fn().mockResolvedValue({
      tags: ["Python"],
      ogpImageUrl: null,
    });

    // 1. 先行 PATCH が URL を repo-a へ変更し、外部取得で待機する
    const firstPatchPromise = updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/repo-a",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      { extractMetadata: slowExtractForOldUrl },
    );

    // 2. 先行の外部取得完了前に後続 PATCH が URL を repo-b へ変更し完了する
    await firstExtractStarted;
    const secondResult = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/repo-b",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      { extractMetadata: fastExtractForNewUrl },
    );
    expect(secondResult.tags).toEqual(["Manual", "Python"]);

    // 3. 遅れて返った repo-a の抽出結果は DB を上書きせず破棄される
    resolveDelayedOldUrl({ tags: ["Rust"], ogpImageUrl: null });
    await firstPatchPromise;

    expect(fake.postStore.get(SAMPLE_POST_ID)?.url).toBe("https://github.com/logeek/repo-b");
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "Manual", source: "manual" },
      { name: "Python", source: "auto" },
    ]);

    // 4. URL 非変更の後続編集（手動タグ差し替え）が抽出中に確定した場合も後続編集を優先する
    let resolveDelayedPostExtract!: (value: { tags: string[]; ogpImageUrl: null }) => void;
    let markThirdExtractStarted!: () => void;
    const thirdExtractStarted = new Promise<void>((resolve) => {
      markThirdExtractStarted = resolve;
    });
    const thirdPatchPromise = updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/repo-c",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn(() => {
          markThirdExtractStarted();
          return new Promise<{ tags: string[]; ogpImageUrl: null }>((resolve) => {
            resolveDelayedPostExtract = resolve;
          });
        }),
      },
    );

    await thirdExtractStarted;
    await updatePost(
      SAMPLE_POST_ID,
      {
        tags: ["OnlyEdited", "onlyedited"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
    );

    resolveDelayedPostExtract({ tags: ["Go"], ogpImageUrl: null });
    await thirdPatchPromise;

    expect(fake.getAttachedTagsWithSource()).toEqual([{ name: "OnlyEdited", source: "manual" }]);

    // 5. 抽出中にタイトル・コメントのみ（URL・タグ非変更）が PATCH された場合は編集内容と自動タグの両方を保持する
    let resolveDelayedTitleRace!: (value: { tags: string[]; ogpImageUrl: null }) => void;
    let markTitleRaceStarted!: () => void;
    const titleRaceStarted = new Promise<void>((resolve) => {
      markTitleRaceStarted = resolve;
    });
    const fourthPatchPromise = updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/repo-d",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn(() => {
          markTitleRaceStarted();
          return new Promise<{ tags: string[]; ogpImageUrl: null }>((resolve) => {
            resolveDelayedTitleRace = resolve;
          });
        }),
      },
    );

    await titleRaceStarted;
    await updatePost(
      SAMPLE_POST_ID,
      {
        title: "抽出中のタイトル更新",
        comment: "コメントも同時更新",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
    );

    resolveDelayedTitleRace({ tags: ["Rust"], ogpImageUrl: null });
    await fourthPatchPromise;

    const latestPost = fake.postStore.get(SAMPLE_POST_ID);
    expect(latestPost?.title).toBe("抽出中のタイトル更新");
    expect(latestPost?.comment).toBe("コメントも同時更新");
    expect(latestPost?.url).toBe("https://github.com/logeek/repo-d");
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "OnlyEdited", source: "manual" },
      { name: "Rust", source: "auto" },
    ]);
  });

  it("同じタグ集合の再設定（tags: [] や auto→manual 同名置換）が抽出中に確定しても tagVersion で検出し上書きしない", async () => {
    // ケース1: 空タグ作品で抽出中に tags: [] を明示設定した場合（名前集合は [] のまま）
    const emptyFake = createMinimalWriteFakeDb();
    let resolveEmptyExtract!: (value: { tags: string[]; ogpImageUrl: null }) => void;
    let markEmptyExtractStarted!: () => void;
    const emptyExtractStarted = new Promise<void>((resolve) => {
      markEmptyExtractStarted = resolve;
    });

    const createPromise = createPost(
      {
        title: "空タグ競合作品",
        url: "https://github.com/logeek/empty-race",
        comment: "",
        status: "published",
        tags: [],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      emptyFake.db,
      {
        extractMetadata: vi.fn(() => {
          markEmptyExtractStarted();
          return new Promise<{ tags: string[]; ogpImageUrl: null }>((resolve) => {
            resolveEmptyExtract = resolve;
          });
        }),
      },
    );

    await emptyExtractStarted;
    await updatePost(
      SAMPLE_POST_ID,
      {
        tags: [],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      emptyFake.db,
    );

    resolveEmptyExtract({ tags: ["TypeScript"], ogpImageUrl: null });
    await createPromise;

    expect(emptyFake.getAttachedTagsWithSource()).toEqual([]);

    // ケース2: 既存 auto タグ ["Rust"] を抽出中に手動タグ ["Rust"] へ置換した場合（名前集合も source 違い）
    const sameNameFake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/rust-tool",
      tags: [{ name: "Rust", source: "auto" }],
    });
    let resolveSameNameExtract!: (value: { tags: string[]; ogpImageUrl: null }) => void;
    let markSameNameExtractStarted!: () => void;
    const sameNameExtractStarted = new Promise<void>((resolve) => {
      markSameNameExtractStarted = resolve;
    });

    const patchPromise = updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/rust-tool",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      sameNameFake.db,
      {
        extractMetadata: vi.fn(() => {
          markSameNameExtractStarted();
          return new Promise<{ tags: string[]; ogpImageUrl: null }>((resolve) => {
            resolveSameNameExtract = resolve;
          });
        }),
      },
    );

    await sameNameExtractStarted;
    await updatePost(
      SAMPLE_POST_ID,
      {
        tags: ["Rust"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      sameNameFake.db,
    );

    resolveSameNameExtract({ tags: ["Rust", "Go"], ogpImageUrl: null });
    await patchPromise;

    expect(sameNameFake.getAttachedTagsWithSource()).toEqual([{ name: "Rust", source: "manual" }]);
  });

  it("既存作品に大文字・小文字違いの重複タグがあっても、DB上の post_tags 行数は10件を超えない", async () => {
    // ケース1: 既存 DB に大文字・小文字違いを含む 10 行が既にある場合は自動タグを 0 件に抑える
    const tenRowsFake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/old-ten-tags",
      tags: [
        { name: "React", source: "manual" },
        { name: "react", source: "manual" },
        { name: "Tag3", source: "manual" },
        { name: "Tag4", source: "manual" },
        { name: "Tag5", source: "manual" },
        { name: "Tag6", source: "manual" },
        { name: "Tag7", source: "manual" },
        { name: "Tag8", source: "manual" },
        { name: "Tag9", source: "manual" },
        { name: "Tag10", source: "manual" },
      ],
    });

    await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/new-ten-tags",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      tenRowsFake.db,
      {
        extractMetadata: vi.fn().mockResolvedValue({
          tags: ["TypeScript", "Go"],
          ogpImageUrl: null,
        }),
      },
    );
    expect(tenRowsFake.getAttachedTagsWithSource()).toHaveLength(10);

    // ケース2: 既存 DB に大文字・小文字違いを含む 9 行がある場合は自動タグを最大 1 件だけ追加して 10 行に収める
    const nineRowsFake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/old-nine-tags",
      tags: [
        { name: "React", source: "manual" },
        { name: "react", source: "manual" },
        { name: "Tag3", source: "manual" },
        { name: "Tag4", source: "manual" },
        { name: "Tag5", source: "manual" },
        { name: "Tag6", source: "manual" },
        { name: "Tag7", source: "manual" },
        { name: "Tag8", source: "manual" },
        { name: "Tag9", source: "manual" },
      ],
    });

    await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/new-nine-tags",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      nineRowsFake.db,
      {
        extractMetadata: vi.fn().mockResolvedValue({
          tags: ["TypeScript", "Go"],
          ogpImageUrl: null,
        }),
      },
    );
    const attached = nineRowsFake.getAttachedTagsWithSource();
    expect(attached).toHaveLength(10);
    expect(attached.filter((item) => item.source === "auto")).toEqual([
      { name: "TypeScript", source: "auto" },
    ]);
  });

  it("同じ GitHub URL を PATCH で再設定して言語構成が変わった場合、旧自動タグを差し替えて5件以内を保つ", async () => {
    const fake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/polyglot-repo",
      tags: [{ name: "Rust", source: "auto" }],
    });

    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/polyglot-repo",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn().mockResolvedValue({
          tags: ["Go", "Python", "Nim", "Ruby", "C"],
          ogpImageUrl: null,
        }),
      },
    );

    expect(updated.tags).toEqual(["Go", "Python", "Nim", "Ruby", "C"]);
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "Go", source: "auto" },
      { name: "Python", source: "auto" },
      { name: "Nim", source: "auto" },
      { name: "Ruby", source: "auto" },
      { name: "C", source: "auto" },
    ]);
  });

  it("同じ GitHub URL を PATCH で再設定し正常に言語0件を取得した場合は旧自動タグを削除し、通信失敗時は維持する", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // ケース1: 正常取得で言語0件（例: GitHub API 200 OK で {} 返却）の場合は手動タグのみ残し旧自動タグを削除する
    const emptySuccessFake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/now-empty-repo",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "Rust", source: "auto" },
      ],
    });
    const fetchEmptyOk = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const cleared = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/now-empty-repo",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      emptySuccessFake.db,
      {
        extractMetadata: (url) => extractMetadataFromUrl(url, { fetchFn: fetchEmptyOk }),
      },
    );
    expect(cleared.tags).toEqual(["Manual"]);
    expect(emptySuccessFake.getAttachedTagsWithSource()).toEqual([
      { name: "Manual", source: "manual" },
    ]);

    // ケース2: GitHub API 通信失敗時は既存の自動タグを維持する
    const failureFake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/failing-repo",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "Rust", source: "auto" },
      ],
    });
    const fetchFailed = vi.fn<typeof fetch>().mockRejectedValue(new Error("network error"));

    const preserved = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://github.com/logeek/failing-repo",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      failureFake.db,
      {
        extractMetadata: (url) => extractMetadataFromUrl(url, { fetchFn: fetchFailed }),
      },
    );
    expect(preserved.tags).toEqual(["Manual", "Rust"]);
    expect(failureFake.getAttachedTagsWithSource()).toEqual([
      { name: "Manual", source: "manual" },
      { name: "Rust", source: "auto" },
    ]);
  });

  it("createPost で本体・手動タグを先に確定するため、外部抽出で例外が起きても作品は保存される", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = createMinimalWriteFakeDb();
    const input: CreatePostInput = {
      title: "フォールバック確認作品",
      url: "https://github.com/logeek/failing",
      comment: "",
      status: "wip",
      tags: ["React"],
      authorDiscordId: SAMPLE_OWNER_ID,
    };

    const created = await createPost(input, fake.db, {
      extractMetadata: vi.fn().mockRejectedValue(new Error("worker aborted")),
    });

    expect(created.tags).toEqual(["React"]);
    expect(fake.postStore.has(SAMPLE_POST_ID)).toBe(true);
    expect(fake.getAttachedTagsWithSource()).toEqual([{ name: "React", source: "manual" }]);
  });

  it("updatePost で url 更新時は手動タグを残して旧自動タグを入れ替え、url 未指定・404/403時は抽出しない", async () => {
    const fake = createMinimalWriteFakeDb({
      url: "https://github.com/logeek/rust-tool",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "Rust", source: "auto" },
      ],
    });
    const extractMetadata = vi.fn().mockResolvedValue({
      tags: ["Go", "Manual"],
      ogpImageUrl: null,
    });

    const patchForbidden: UpdatePostInput = {
      url: "https://github.com/logeek/go-tool",
      authorDiscordId: "999999999999999999",
    };
    await expect(
      updatePost(SAMPLE_POST_ID, patchForbidden, fake.db, { extractMetadata }),
    ).rejects.toThrow();
    expect(extractMetadata).not.toHaveBeenCalled();

    const patchWithUrl: UpdatePostInput = {
      url: "https://github.com/logeek/go-tool",
      authorDiscordId: SAMPLE_OWNER_ID,
    };
    const updated = await updatePost(SAMPLE_POST_ID, patchWithUrl, fake.db, { extractMetadata });
    expect(extractMetadata).toHaveBeenCalledTimes(1);
    expect(updated.tags).toEqual(["Manual", "Go"]);
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "Manual", source: "manual" },
      { name: "Go", source: "auto" },
    ]);

    const patchWithoutUrl: UpdatePostInput = {
      title: "タイトルのみ更新",
      authorDiscordId: SAMPLE_OWNER_ID,
    };
    const titleUpdated = await updatePost(SAMPLE_POST_ID, patchWithoutUrl, fake.db, {
      extractMetadata,
    });
    expect(extractMetadata).toHaveBeenCalledTimes(1);
    expect(titleUpdated.tags).toEqual(["Go", "Manual"]);
  });

  it("許可 Web ホストの createPost / updatePost で OGP 画像の保存・同一 URL 再取得での削除・通信失敗時の保持を行う", async () => {
    const fake = createMinimalWriteFakeDb();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          `<html><head><meta property="og:image" content="/cover.png" /><script src="/_next/static/app.js"></script></head></html>`,
          {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "X-Vercel-Id": "hnd1::xyz",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(`<html><head><title>Plain Site</title></head><body></body></html>`, {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      );

    const created = await createPost(
      {
        title: "公開サイト作品",
        url: "https://showcase.logeek.dev/",
        comment: "OGP とタグ自動抽出",
        status: "published",
        tags: ["Portfolio"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url) =>
          extractMetadataFromUrl(url, {
            allowedWebHosts: ["showcase.logeek.dev"],
            fetchFn: fetchMock,
          }),
      },
    );

    expect(created.ogpImageUrl).toBe("https://showcase.logeek.dev/cover.png");
    expect(created.tags).toEqual(["Portfolio", "Next.js", "Vercel"]);
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "Portfolio", source: "manual" },
      { name: "Next.js", source: "auto" },
      { name: "Vercel", source: "auto" },
    ]);

    // 同一 URL の正常再取得で og:image が消えていたら古い ogpImageUrl と自動タグをクリアする
    const clearedSameUrl = await updatePost(
      created.id,
      {
        url: "https://showcase.logeek.dev/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url) =>
          extractMetadataFromUrl(url, {
            allowedWebHosts: ["showcase.logeek.dev"],
            fetchFn: fetchMock,
          }),
      },
    );

    expect(clearedSameUrl.ogpImageUrl).toBeNull();
    expect(clearedSameUrl.tags).toEqual(["Portfolio"]);

    // 別の許可サイトで一度 OGP を設定したあと、通信失敗時は既存 OGP 画像を維持する
    const reAdded = await updatePost(
      created.id,
      {
        url: "https://showcase.logeek.dev/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn().mockResolvedValue({
          tags: ["Astro"],
          ogpImageUrl: "https://showcase.logeek.dev/new.png",
        }),
      },
    );
    expect(reAdded.ogpImageUrl).toBe("https://showcase.logeek.dev/new.png");

    vi.spyOn(console, "warn").mockImplementation(() => {});
    const preservedOnFail = await updatePost(
      created.id,
      {
        url: "https://showcase.logeek.dev/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn().mockRejectedValue(new Error("fetch timeout")),
      },
    );
    expect(preservedOnFail.ogpImageUrl).toBe("https://showcase.logeek.dev/new.png");
    expect(preservedOnFail.tags).toEqual(["Astro", "Portfolio"]);
  });

  it("同一 URL の並行 PATCH で再取得開始時に tagVersion を進め、遅延した古い OGP 画像で上書きしない", async () => {
    const fake = createMinimalWriteFakeDb();
    let resolveSlow!: (value: { tags: string[]; ogpImageUrl: string | null }) => void;
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });

    const slowExtract = vi.fn(() => {
      markSlowStarted();
      return new Promise<{ tags: string[]; ogpImageUrl: string | null }>((resolve) => {
        resolveSlow = resolve;
      });
    });

    const postPromise = createPost(
      {
        title: "OGP競合テスト",
        url: "https://showcase.logeek.dev/",
        comment: "",
        status: "published",
        tags: ["Portfolio"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      { extractMetadata: slowExtract },
    );

    await slowStarted;

    const fasterUpdated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://showcase.logeek.dev/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: vi.fn().mockResolvedValue({
          tags: [],
          ogpImageUrl: "https://showcase.logeek.dev/fresh.png",
        }),
      },
    );
    expect(fasterUpdated.ogpImageUrl).toBe("https://showcase.logeek.dev/fresh.png");

    resolveSlow({
      tags: ["Next.js"],
      ogpImageUrl: "https://showcase.logeek.dev/stale.png",
    });
    await postPromise;

    expect(fake.postStore.get(SAMPLE_POST_ID)?.ogpImageUrl).toBe(
      "https://showcase.logeek.dev/fresh.png",
    );
    expect(fake.getAttachedTagsWithSource()).toEqual([{ name: "Portfolio", source: "manual" }]);
  });

  it("GitHub Pages URL の再取得で言語 API のみ失敗した場合は既存の自動言語タグを保持し、自動タグ上限5件を超えない", async () => {
    const fake = createMinimalWriteFakeDb({
      url: "https://alice.github.io/my-game/",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "TypeScript", source: "auto" },
        { name: "JavaScript", source: "auto" },
        { name: "CSS", source: "auto" },
        { name: "HTML", source: "auto" },
        { name: "Shell", source: "auto" },
      ],
    });

    const fetchFail = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response("Service Unavailable", {
        status: 503,
      }),
    );

    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://alice.github.io/my-game/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url) => extractMetadataFromUrl(url, { fetchFn: fetchFail }),
      },
    );

    expect(updated.tags).toEqual(["CSS", "HTML", "JavaScript", "Manual", "Shell", "TypeScript"]);
    const attached = fake.getAttachedTagsWithSource();
    expect(attached.filter((item) => item.source === "auto")).toEqual([
      { name: "TypeScript", source: "auto" },
      { name: "JavaScript", source: "auto" },
      { name: "CSS", source: "auto" },
      { name: "HTML", source: "auto" },
      { name: "Shell", source: "auto" },
    ]);
    expect(attached.some((item) => item.name === "GitHub Pages")).toBe(false);
  });

  it("HTML 未取得の URL や 64KB 打ち切りレスポンスの同一 URL 再取得では既存の OGP 画像と自動タグを消さない", async () => {
    const unfetchedFake = createMinimalWriteFakeDb({
      url: "https://unlisted.logeek.dev/",
      ogpImageUrl: "https://cdn.logeek.dev/saved.png",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "Next.js", source: "auto" },
      ],
    });
    const fetchSpy = vi.fn<typeof fetch>();

    const afterUnfetched = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://unlisted.logeek.dev/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      unfetchedFake.db,
      {
        extractMetadata: (url) => extractMetadataFromUrl(url, { fetchFn: fetchSpy }),
      },
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(afterUnfetched.ogpImageUrl).toBe("https://cdn.logeek.dev/saved.png");
    expect(afterUnfetched.tags).toEqual(["Manual", "Next.js"]);

    // 64KB（ここでは maxBytes: 40）で打ち切られたレスポンスでは og:image 等が後ろにあっても既存値を維持する
    const truncatedFake = createMinimalWriteFakeDb({
      url: "https://showcase.logeek.dev/",
      ogpImageUrl: "https://cdn.logeek.dev/saved.png",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "Next.js", source: "auto" },
      ],
    });
    const truncatedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        `<html><head><style>${"x".repeat(100)}</style><meta property="og:image" content="https://cdn.logeek.dev/late.png" /></head></html>`,
        {
          status: 200,
          headers: { "Content-Type": "text/html" },
        },
      ),
    );

    const afterTruncated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://showcase.logeek.dev/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      truncatedFake.db,
      {
        extractMetadata: (url) =>
          extractMetadataFromUrl(url, {
            allowedWebHosts: ["showcase.logeek.dev"],
            maxBytes: 40,
            fetchFn: truncatedFetch,
          }),
      },
    );

    expect(afterTruncated.ogpImageUrl).toBe("https://cdn.logeek.dev/saved.png");
    expect(afterTruncated.tags).toEqual(["Manual", "Next.js"]);
  });
});

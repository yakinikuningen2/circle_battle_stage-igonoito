import type { CreatePostInput, UpdatePostInput } from "@logeek/shared";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../db/client";
import { authors, postIdempotencyKeys, postTags, posts, tags } from "../db/schema";
import { computeCreatePostRequestHash } from "../utils/idempotency";
import { refreshAuthorGithubTags } from "./author-github-tag-refresh";
import {
  createAuthorRepositoryTagLookup,
  extractMetadataFromUrl,
  extractMetadataSafely,
  extractTechTagsFromPackageJsonText,
  mergePostTags,
  parseGitHubPagesUrl,
  parseGitHubRepositoryUrl,
} from "./metadata-extractor";
import { createPost, createPostWithIdempotency, updatePost } from "./post-write-service";

const SAMPLE_POST_ID = "550e8400-e29b-41d4-a716-446655440001";
const SAMPLE_OWNER_ID = "123456789012345678";
const FIXED_NOW = new Date("2026-12-12T08:00:00.000Z");
const pgDialect = new PgDialect();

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

describe("プロフィール更新時の GitHub リポジトリ抽出", () => {
  const homepage = "https://zashikiwarashi.vercel.app/";
  const repo = {
    owner: { login: "alice" },
    name: "zashikiwarashi",
    homepage,
    language: "TypeScript",
  };

  const createFetch = (repos: unknown[], manifestStatus = 200) =>
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe("api.github.com");
      if (url.pathname === "/users/alice/repos") return Response.json(repos);
      if (url.pathname === "/repos/alice/zashikiwarashi/languages") {
        return Response.json({ TypeScript: 34_000, CSS: 7_000 });
      }
      if (url.pathname === "/repos/alice/zashikiwarashi/contents/package.json") {
        if (manifestStatus !== 200) return new Response(null, { status: manifestStatus });
        return Response.json({
          encoding: "base64",
          content: Buffer.from(
            JSON.stringify({
              dependencies: { three: "^0.180.0" },
              devDependencies: { vite: "^7.2.2", typescript: "~5.9.3" },
            }),
          ).toString("base64"),
        });
      }
      return new Response(null, { status: 404 });
    });

  it("公開サイトは取得せず GitHub の一覧を一度だけ取得して、完全一致の技術を補える", async () => {
    const fetchFn = createFetch([repo]);
    const lookup = await createAuthorRepositoryTagLookup("alice", {
      fetchFn,
      deadlineMs: Date.now() + 5_000,
    });
    await expect(lookup("https://zashikiwarashi.vercel.app")).resolves.toEqual(
      expect.arrayContaining(["TypeScript", "Three.js", "Vite"]),
    );
    await expect(lookup("https://zashikiwarashi.vercel.app/unrelated")).resolves.toEqual([]);
    expect(
      fetchFn.mock.calls.filter(([input]) => String(input).includes("/users/alice/repos")),
    ).toHaveLength(1);
  });

  it("同名だけ・重複 homepage・fork・他人のリポジトリは書き込み候補にしない", async () => {
    for (const repos of [
      [{ ...repo, homepage: null }],
      [repo, { ...repo, name: "ambiguous" }],
      [{ ...repo, fork: true }],
      [{ ...repo, owner: { login: "another" } }],
    ]) {
      const fetchFn = createFetch(repos);
      const lookup = await createAuthorRepositoryTagLookup("alice", {
        fetchFn,
        deadlineMs: Date.now() + 5_000,
      });
      await expect(lookup(homepage)).resolves.toEqual([]);
      expect(fetchFn).toHaveBeenCalledOnce();
    }
  });

  it("部分障害では不完全な結果でタグを更新しない", async () => {
    const lookup = await createAuthorRepositoryTagLookup("alice", {
      fetchFn: createFetch([repo], 503),
      deadlineMs: Date.now() + 5_000,
    });
    await expect(lookup(homepage)).resolves.toEqual([]);
  });
});

describe("extractMetadataFromUrl / extractMetadataSafely", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GitHub リポジトリの使用言語比率上位から技術タグを生成し、トークンは api.github.com のみに送る", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/logeek/gallery") {
        return new Response(JSON.stringify({ private: false, visibility: "public" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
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
      );
    });

    const extracted = await extractMetadataFromUrl("https://github.com/logeek/gallery", {
      githubToken: "ghp_dummy_token_value",
      fetchFn,
    });

    expect(extracted).toEqual({
      tags: ["TypeScript", "JavaScript", "CSS", "HTML", "Shell"],
      ogpImageUrl: null,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls.map((call) => call[0])).toEqual([
      "https://api.github.com/repos/logeek/gallery",
      "https://api.github.com/repos/logeek/gallery/languages",
    ]);
    for (const call of fetchFn.mock.calls) {
      const headers = new Headers(call[1]?.headers);
      expect(headers.get("authorization")).toBe("Bearer ghp_dummy_token_value");
    }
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
  authorGithubUsername?: string | null;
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

  let authorGithubUsername = initial?.authorGithubUsername;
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
          execute: async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
            const compiled = pgDialect.sqlToQuery(query);
            if (compiled.sql.startsWith("select pg_advisory_xact_lock(")) {
              return { rows: [], rowCount: 1 };
            }

            if (compiled.sql.startsWith('insert into "tags"')) {
              const tagNames = compiled.params[0] as string[];
              let insertedCount = 0;
              for (const name of tagNames) {
                if (!tagMap.has(name)) {
                  tagSeq += 1;
                  tagMap.set(name, `tag-${tagSeq}`);
                  insertedCount += 1;
                }
              }
              return { rows: [], rowCount: insertedCount };
            }
            if (compiled.sql.startsWith('insert into "post_tags"')) {
              const hasSourceColumn = compiled.sql.includes('"source"');
              const postId = compiled.params[0] as string;
              const source = hasSourceColumn ? (compiled.params[1] as "manual" | "auto") : "manual";
              const tagNames = (
                hasSourceColumn ? compiled.params[2] : compiled.params[1]
              ) as string[];
              let insertedCount = 0;
              for (const name of tagNames) {
                const tagId = tagMap.get(name);
                if (!tagId) continue;
                const exists = postTagRows.some(
                  (existing) => existing.postId === postId && existing.tagId === tagId,
                );
                if (!exists) {
                  postTagRows.push({ postId, tagId, source });
                  insertedCount += 1;
                }
              }
              return { rows: [], rowCount: insertedCount };
            }
            throw new Error(`Unexpected execute SQL: ${compiled.sql}`);
          },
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
                    limit: async (limit: number) => {
                      const [authorId, url, exceptPostId] = extractStringParams(condition);
                      return Array.from(postStore.values())
                        .filter(
                          (row) =>
                            row.authorDiscordId === authorId &&
                            row.url === url &&
                            row.id !== exceptPostId,
                        )
                        .slice(0, limit);
                    },
                    for: async () => {
                      const [targetPostId] = extractStringParams(condition);
                      const row = targetPostId ? postStore.get(targetPostId) : undefined;
                      return row ? [row] : [];
                    },
                  }),
                };
              }
              if (table === authors) {
                return {
                  where: (condition: unknown) =>
                    Object.assign(
                      Promise.resolve(
                        authorGithubUsername !== undefined
                          ? [{ githubUsername: authorGithubUsername }]
                          : [],
                      ),
                      {
                        for: async (lock: string) => {
                          expect(lock).toBe("share");
                          expect(extractStringParams(condition)).toEqual([SAMPLE_OWNER_ID]);
                          return [
                            {
                              githubUsername: authorGithubUsername,
                              displayName: "作者",
                              xUsername: null,
                            },
                          ];
                        },
                      },
                    ),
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
    setAuthorGithubUsername: (next: string | null) => {
      authorGithubUsername = next;
    },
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

describe("プロフィール更新後の既存タグ補完", () => {
  const homepage = "https://zashikiwarashi.vercel.app/";
  const image = "https://zashikiwarashi.vercel.app/ogp.png";
  const request = { discordUserId: SAMPLE_OWNER_ID, username: "alice" };

  const setup = () => {
    const fake = createMinimalWriteFakeDb({
      url: homepage,
      ogpImageUrl: image,
      tags: [
        { name: "ゲーム", source: "manual" },
        { name: "Vercel", source: "auto" },
        { name: "Vite", source: "auto" },
      ],
      authorGithubUsername: request.username,
    });
    const post = fake.postStore.get(SAMPLE_POST_ID)!;
    const another = {
      ...post,
      id: "550e8400-e29b-41d4-a716-446655440002",
      authorDiscordId: "111111111111111111",
    };
    fake.postStore.set(another.id, another);
    const db = {
      ...fake.db,
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: unknown) => ({
            orderBy: async () => {
              expect(table).toBe(posts);
              const [selectedAuthor] = extractStringParams(condition);
              expect(selectedAuthor).toBe(SAMPLE_OWNER_ID);
              return [...fake.postStore.values()]
                .filter((candidate) => candidate.authorDiscordId === selectedAuthor)
                .map(({ id, url, tagVersion }) => ({ id, url, tagVersion }));
            },
          }),
        }),
      }),
    } as unknown as Database;
    return { fake, db, post, another };
  };

  it("本人だけにタグを追加し、手動・既存自動タグ、公開状態、OGP、紹介文は維持する", async () => {
    const { fake, db, another, post } = setup();
    const lookup = vi.fn(async () => ["TypeScript", "Three.js", "Vite"]);
    const onPostUpdated = vi.fn();
    await refreshAuthorGithubTags(request, (fn) => fn(db), {
      createTagLookup: vi.fn(async () => lookup),
      onPostUpdated,
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(homepage);
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "ゲーム", source: "manual" },
      { name: "Vercel", source: "auto" },
      { name: "Vite", source: "auto" },
      { name: "TypeScript", source: "auto" },
      { name: "Three.js", source: "auto" },
    ]);
    expect(fake.postStore.get(another.id)).toEqual(another);
    expect(onPostUpdated).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: post.title,
        comment: post.comment,
        status: "wip",
        ogpImageUrl: image,
        author: { displayName: "作者", githubUrl: "https://github.com/alice", xUrl: null },
      }),
    );
  });

  it.each(["GitHub変更", "GitHub解除", "URL変更", "手動タグ変更"] as const)(
    "%s が解析中に行われたら、先行の結果を反映しない",
    async (change) => {
      const { fake, db, post } = setup();
      const initialTags = fake.getAttachedTagsWithSource();
      const onPostUpdated = vi.fn();
      await refreshAuthorGithubTags(request, (fn) => fn(db), {
        createTagLookup: async () => async () => {
          if (change === "GitHub変更") fake.setAuthorGithubUsername("another");
          if (change === "GitHub解除") fake.setAuthorGithubUsername(null);
          if (change === "URL変更") post.url = "https://new.example.com/";
          if (change === "手動タグ変更") post.tagVersion++;
          return ["TypeScript", "Three.js"];
        },
        onPostUpdated,
      });
      expect(fake.getAttachedTagsWithSource()).toEqual(initialTags);
      expect(onPostUpdated).not.toHaveBeenCalled();
    },
  );
});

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

  it("作者の github_username と homepage 一致から公開リポを特定し、言語・package.json・topics・ホスティングを抽出する", async () => {
    const packageJsonContent = Buffer.from(
      JSON.stringify({
        dependencies: {
          next: "15.0.0",
          react: "19.0.0",
          "react-dom": "19.0.0",
          "drizzle-orm": "0.40.0",
        },
        devDependencies: {
          tailwindcss: "4.0.0",
          typescript: "5.8.0",
        },
      }),
      "utf-8",
    ).toString("base64");

    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/alice-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "other-project",
              owner: { login: "alice-dev" },
              homepage: "https://other.example.com",
              language: "Python",
              topics: ["django"],
              fork: false,
              archived: false,
            },
            {
              name: "showcase-web",
              owner: { login: "alice-dev" },
              homepage: "https://my-showcase.vercel.app",
              language: "TypeScript",
              topics: ["nextjs", "hackathon-2026", "drizzle-orm"],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/alice-dev/showcase-web/languages") {
        return new Response(JSON.stringify({ TypeScript: 45000, CSS: 3000, HTML: 500 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/alice-dev/showcase-web/contents/package.json") {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: `${packageJsonContent.slice(0, 20)}\n${packageJsonContent.slice(20)}`,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const extracted = await extractMetadataFromUrl("https://my-showcase.vercel.app/", {
      authorGithubUsername: "alice-dev",
      githubToken: "ghp_author_token",
      fetchFn,
    });

    // 主要言語(TypeScript) -> package.json(Next.js, React, Tailwind CSS, Drizzle) が優先され、最大5件に収まる
    expect(extracted).toEqual({
      tags: ["TypeScript", "Next.js", "React", "Tailwind CSS", "Drizzle"],
      ogpImageUrl: null,
      preserveExistingOgp: true,
    });
    // repos / languages / package.json / index.html の 4 回のみ通信すること
    expect(fetchFn).toHaveBeenCalledTimes(4);
    const firstCallHeaders = new Headers(fetchFn.mock.calls[0]?.[1]?.headers);
    expect(firstCallHeaders.get("authorization")).toBe("Bearer ghp_author_token");
  });

  it("homepage 未設定でも一意なサブドメイン名・パススラッグ一致と Python/Rust/Go マニフェスト解析が動作する", async () => {
    const pyprojectB64 = Buffer.from(
      '[project]\ndependencies = ["fastapi>=0.115", "pydantic>=2.0"]\n',
      "utf-8",
    ).toString("base64");

    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/bob-ml/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "ai-inference-api",
              owner: { login: "bob-ml" },
              homepage: null,
              language: "Python",
              topics: ["llm"],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/bob-ml/ai-inference-api/languages") {
        return new Response(JSON.stringify({ Python: 24000, Dockerfile: 400 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/bob-ml/ai-inference-api/contents/pyproject.toml") {
        return new Response(JSON.stringify({ encoding: "base64", content: pyprojectB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const extracted = await extractMetadataFromUrl("https://ai-inference-api.onrender.com/", {
      authorGithubUsername: "bob-ml",
      fetchFn,
    });

    expect(extracted).toEqual({
      tags: ["Python", "FastAPI", "Pydantic", "LLM", "Render"],
      ogpImageUrl: null,
      preserveExistingOgp: true,
    });
  });

  it("マルチテナントルート・汎用スラッグの誤一致や不正ユーザー名での不要通信を防ぎ、API失敗時も安全にフォールバックする", async () => {
    const zennFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            name: "my-blog-post",
            owner: { login: "carol" },
            homepage: "https://zenn.dev",
            language: "Rust",
            topics: ["rust"],
            fork: false,
            archived: false,
          },
          {
            name: "app",
            owner: { login: "carol" },
            homepage: null,
            language: "Go",
            topics: [],
            fork: false,
            archived: false,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    // zenn.dev のルート homepage や汎用名 "app" サブドメインには誤一致しない
    const zennResult = await extractMetadataFromUrl("https://zenn.dev/carol/articles/hello", {
      authorGithubUsername: "carol",
      fetchFn: zennFetch,
    });
    expect(zennResult).toEqual({
      tags: [],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
    expect(zennFetch).toHaveBeenCalledTimes(1);

    const genericSubdomainResult = await extractMetadataFromUrl("https://app.vercel.app/", {
      authorGithubUsername: "carol",
      fetchFn: zennFetch,
    });
    expect(genericSubdomainResult).toEqual({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    // 不正ユーザー名では外部通信を行わない
    const invalidFetch = vi.fn<typeof fetch>();
    expect(
      await extractMetadataFromUrl("https://my-site.pages.dev/", {
        authorGithubUsername: "settings",
        fetchFn: invalidFetch,
      }),
    ).toEqual({
      tags: ["Cloudflare Pages"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
    expect(invalidFetch).not.toHaveBeenCalled();

    // GitHub API 障害時はホスティングタグ＋既存タグ保護にフォールバックする
    const failingFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("rate limited", { status: 403 }));
    expect(
      await extractMetadataFromUrl("https://my-site.pages.dev/", {
        authorGithubUsername: "carol",
        fetchFn: failingFetch,
      }),
    ).toEqual({
      tags: ["Cloudflare Pages"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("extractTechTagsFromPackageJsonText は Vite 派生フレームワーク優先と安全パースを守る", () => {
    expect(
      extractTechTagsFromPackageJsonText(
        JSON.stringify({
          dependencies: {
            astro: "5.0.0",
            react: "19.0.0",
          },
          devDependencies: {
            vite: "6.0.0",
            tailwindcss: "4.0.0",
          },
        }),
      ),
    ).toEqual(["Astro", "React", "Tailwind CSS"]);

    expect(extractTechTagsFromPackageJsonText("{invalid-json")).toEqual([]);
  });

  it("createPost で authors.githubUsername を取得し、トランザクション外で一般 URL からリポジトリ技術タグを自動保存する", async () => {
    const fake = createMinimalWriteFakeDb({ authorGithubUsername: "alice-dev" });
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/alice-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "my-shader",
              owner: { login: "alice-dev" },
              homepage: "https://shader-demo.pages.dev",
              language: "TypeScript",
              topics: ["webgl"],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/alice-dev/my-shader/languages") {
        return new Response(JSON.stringify({ TypeScript: 9000, GLSL: 4000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/alice-dev/my-shader/contents/package.json") {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(JSON.stringify({ dependencies: { three: "0.170.0" } })).toString(
              "base64",
            ),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const created = await createPost(
      {
        title: "WebGL シェーダー作品",
        url: "https://shader-demo.pages.dev/",
        comment: "一般URLから作者GitHubリポを探索",
        status: "published",
        tags: ["Manual"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        githubToken: "ghp_create_post_token",
        extractMetadata: (url, opts) => extractMetadataFromUrl(url, { ...opts, fetchFn }),
      },
    );

    expect(created.tags).toEqual([
      "Manual",
      "TypeScript",
      "Three.js",
      "WebGL",
      "Cloudflare Pages",
      "GLSL",
    ]);
    expect(fake.getAttachedTagsWithSource()).toEqual([
      { name: "Manual", source: "manual" },
      { name: "TypeScript", source: "auto" },
      { name: "Three.js", source: "auto" },
      { name: "WebGL", source: "auto" },
      { name: "Cloudflare Pages", source: "auto" },
      { name: "GLSL", source: "auto" },
    ]);
  });

  it("クエリパラメータで別作品を指す URL と別 homepage 設定済みリポジトリを誤一致させない", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/alice-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "work-a",
              owner: { login: "alice-dev" },
              homepage: "https://www.youtube.com/watch?v=workA",
              language: "Go",
              topics: [],
              fork: false,
              archived: false,
            },
            {
              name: "cool-app",
              owner: { login: "alice-dev" },
              homepage: "https://another-domain.example.dev/released",
              language: "Rust",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/alice-dev/work-a/languages") {
        return new Response(JSON.stringify({ Go: 12000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    // workB は workA の homepage とクエリが異なるため Go が付与されない
    const workB = await extractMetadataFromUrl("https://youtube.com/watch?v=workB", {
      authorGithubUsername: "alice-dev",
      fetchFn,
    });
    expect(workB).toEqual({
      tags: [],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    // cool-app.vercel.app はリポ名が一致しても別の有効 homepage が設定されているため採用しない
    const conflictingSlug = await extractMetadataFromUrl("https://cool-app.vercel.app/", {
      authorGithubUsername: "alice-dev",
      fetchFn,
    });
    expect(conflictingSlug).toEqual({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("package.json 取得のみ 503 で失敗した場合は既存自動タグを保持し、Python コメント内の偽依存を誤検出しない", async () => {
    const fake = createMinimalWriteFakeDb({
      url: "https://my-showcase.vercel.app/",
      authorGithubUsername: "alice-dev",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "TypeScript", source: "auto" },
        { name: "Next.js", source: "auto" },
        { name: "React", source: "auto" },
        { name: "Vercel", source: "auto" },
      ],
    });

    const partialErrorFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/alice-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "showcase",
              owner: { login: "alice-dev" },
              homepage: "https://my-showcase.vercel.app",
              language: "TypeScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/alice-dev/showcase/languages") {
        return new Response(JSON.stringify({ TypeScript: 30000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/alice-dev/showcase/contents/package.json") {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://my-showcase.vercel.app/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url, opts) =>
          extractMetadataFromUrl(url, { ...opts, fetchFn: partialErrorFetch }),
      },
    );

    expect(updated.tags).toEqual(["Manual", "Next.js", "React", "TypeScript", "Vercel"]);

    // Python マニフェストの # コメント行からはタグを誤検出しない
    const commentedPyprojectB64 = Buffer.from(
      '# fastapi torch\n[project]\nname = "cli-tool"\n# TODO: add django later\ndependencies = ["pydantic>=2.0"] # flask\n',
      "utf-8",
    ).toString("base64");
    const pyFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/py-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "cli-tool",
              owner: { login: "py-dev" },
              homepage: "https://cli-tool.example.dev",
              language: "Python",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/py-dev/cli-tool/languages") {
        return new Response(JSON.stringify({ Python: 10000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/py-dev/cli-tool/contents/pyproject.toml") {
        return new Response(
          JSON.stringify({ encoding: "base64", content: commentedPyprojectB64 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const pyExtracted = await extractMetadataFromUrl("https://cli-tool.example.dev/", {
      authorGithubUsername: "py-dev",
      fetchFn: pyFetch,
    });
    expect(pyExtracted.tags).toEqual(["Python", "Pydantic"]);
  });

  it("外部通信全体に共通の totalTimeoutMs 制限を適用し、遅延連鎖による長時間待機を防ぐ", async () => {
    const delayedFetch = vi.fn<typeof fetch>().mockImplementation((input, init) => {
      const url = String(input);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (url.startsWith("https://api.github.com/users/slow-dev/repos")) {
            resolve(
              new Response(
                JSON.stringify([
                  {
                    name: "slow-app",
                    owner: { login: "slow-dev" },
                    homepage: "https://slow-app.vercel.app",
                    language: "Python",
                    topics: [],
                    fork: false,
                    archived: false,
                  },
                ]),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
            return;
          }
          resolve(new Response("not found", { status: 404 }));
        }, 75);

        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });

    const startedAt = Date.now();
    const extracted = await extractMetadataFromUrl("https://slow-app.vercel.app/", {
      authorGithubUsername: "slow-dev",
      timeoutMs: 120,
      totalTimeoutMs: 110,
      fetchFn: delayedFetch,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(200);
    expect(extracted).toEqual({
      tags: ["Python", "Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("非公開リポジトリ（private: true / visibility !== public）は GITHUB_TOKEN 設定時でも公開タグへ露出しない", async () => {
    const privateDirectFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/org/secret-repo") {
        return new Response(JSON.stringify({ private: true, visibility: "private" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/org/secret-repo/languages") {
        return new Response(JSON.stringify({ Rust: 80000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    expect(
      await extractMetadataFromUrl("https://github.com/org/secret-repo", {
        githubToken: "ghp_overprivileged_token",
        fetchFn: privateDirectFetch,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: null,
    });

    const privateAuthorListFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            name: "secret-project",
            owner: { login: "alice-dev" },
            homepage: "https://secret-project.vercel.app",
            language: "Rust",
            topics: ["rust"],
            private: true,
            visibility: "private",
            fork: false,
            archived: false,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    expect(
      await extractMetadataFromUrl("https://secret-project.vercel.app/", {
        authorGithubUsername: "alice-dev",
        githubToken: "ghp_overprivileged_token",
        fetchFn: privateAuthorListFetch,
      }),
    ).toEqual({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("authors テーブル参照権限がない DB 環境でも Phase 1 トランザクションを失敗させず投稿を登録できる", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = createMinimalWriteFakeDb();
    const dbWithSelectFailure = Object.assign(Object.create(null), fake.db, {
      select: () => ({
        from: () => ({
          where: async () => {
            throw new Error("permission denied for table authors");
          },
        }),
      }),
    }) as Database;

    const extractMetadata = vi.fn().mockResolvedValue({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    const created = await createPost(
      {
        title: "権限未設定環境テスト",
        url: "https://app.vercel.app/",
        comment: "500 にならず投稿できる",
        status: "published",
        tags: ["Manual"],
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      dbWithSelectFailure,
      { extractMetadata },
    );

    expect(created.tags).toEqual(["Manual", "Vercel"]);
    expect(fake.postStore.has(SAMPLE_POST_ID)).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("permission denied for table authors");
  });

  it("package.json の破損 JSON・不正デコード時も既存自動タグを維持する", async () => {
    const fake = createMinimalWriteFakeDb({
      url: "https://my-showcase.vercel.app/",
      authorGithubUsername: "alice-dev",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "TypeScript", source: "auto" },
        { name: "Next.js", source: "auto" },
        { name: "React", source: "auto" },
        { name: "Vercel", source: "auto" },
      ],
    });

    const brokenJsonFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/alice-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "showcase",
              owner: { login: "alice-dev" },
              homepage: "https://my-showcase.vercel.app",
              language: "TypeScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/alice-dev/showcase/languages") {
        return new Response(JSON.stringify({ TypeScript: 30000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/alice-dev/showcase/contents/package.json") {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from("{broken-json", "utf-8").toString("base64"),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://my-showcase.vercel.app/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url, opts) =>
          extractMetadataFromUrl(url, { ...opts, fetchFn: brokenJsonFetch }),
      },
    );

    expect(updated.tags).toEqual(["Manual", "Next.js", "React", "TypeScript", "Vercel"]);
  });

  it("ハッシュ・ポート番号の違いとサブドメイン/パス複数候補の曖昧一致を区別して誤付与を防ぐ", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/alice-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "game-a",
              owner: { login: "alice-dev" },
              homepage: "https://games.logeek.dev/#/game-a",
              language: "Go",
              topics: [],
              fork: false,
              archived: false,
            },
            {
              name: "port-app",
              owner: { login: "alice-dev" },
              homepage: "https://demo.logeek.dev:8080/app",
              language: "Rust",
              topics: [],
              fork: false,
              archived: false,
            },
            {
              name: "alpha",
              owner: { login: "alice-dev" },
              homepage: null,
              language: "Ruby",
              topics: [],
              fork: false,
              archived: false,
            },
            {
              name: "beta",
              owner: { login: "alice-dev" },
              homepage: null,
              language: "Elixir",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });

    // #/game-b は #/game-a とハッシュが異なるため一致しない
    expect(
      await extractMetadataFromUrl("https://games.logeek.dev/#/game-b", {
        authorGithubUsername: "alice-dev",
        fetchFn,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    // ポート 9000 はポート 8080 の homepage と異なるため一致しない
    expect(
      await extractMetadataFromUrl("https://demo.logeek.dev:9000/app", {
        authorGithubUsername: "alice-dev",
        fetchFn,
      }),
    ).toEqual({
      tags: [],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });

    // サブドメイン(alpha)とパス(beta)が別リポジトリに一致する場合は曖昧なため付与を見送る
    expect(
      await extractMetadataFromUrl("https://alpha.vercel.app/beta", {
        authorGithubUsername: "alice-dev",
        fetchFn,
      }),
    ).toEqual({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("pyproject.toml の説明文を誤検出せず、ツール設定のみの場合は requirements.txt を参照する", async () => {
    const toolOnlyPyprojectB64 = Buffer.from(
      '[tool.ruff]\nline-length = 100\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "utf-8",
    ).toString("base64");
    const requirementsB64 = Buffer.from(
      "# 以前は Django を検討\nfastapi[standard]>=0.115.0\nuvicorn>=0.30\n",
      "utf-8",
    ).toString("base64");

    const toolOnlyFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/py-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "api-server",
              owner: { login: "py-dev" },
              homepage: "https://api-server.onrender.com",
              language: "Python",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/py-dev/api-server/languages") {
        return new Response(JSON.stringify({ Python: 15000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/py-dev/api-server/contents/pyproject.toml") {
        return new Response(JSON.stringify({ encoding: "base64", content: toolOnlyPyprojectB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/py-dev/api-server/contents/requirements.txt") {
        return new Response(JSON.stringify({ encoding: "base64", content: requirementsB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const fromReq = await extractMetadataFromUrl("https://api-server.onrender.com/", {
      authorGithubUsername: "py-dev",
      fetchFn: toolOnlyFetch,
    });
    expect(fromReq.tags).toEqual(["Python", "FastAPI", "Render"]);

    // description に「以前はDjangoを使用」と書かれていても dependencies の FastAPI のみ検出する
    const descPyprojectB64 = Buffer.from(
      '[project]\nname = "modern-api"\ndescription = "以前はDjangoを使用していたがFastAPIへ移行"\ndependencies = ["fastapi>=0.115"]\n',
      "utf-8",
    ).toString("base64");
    const descFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/py-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "modern-api",
              owner: { login: "py-dev" },
              homepage: "https://modern-api.onrender.com",
              language: "Python",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/py-dev/modern-api/languages") {
        return new Response(JSON.stringify({ Python: 15000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/py-dev/modern-api/contents/pyproject.toml") {
        return new Response(JSON.stringify({ encoding: "base64", content: descPyprojectB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const fromPyproject = await extractMetadataFromUrl("https://modern-api.onrender.com/", {
      authorGithubUsername: "py-dev",
      fetchFn: descFetch,
    });
    expect(fromPyproject.tags).toEqual(["Python", "FastAPI", "Render"]);
  });

  it("pyproject.toml の複数行配列内の extras 角括弧と開発用依存のみのフォールバックを正しく処理する", async () => {
    const multilineExtrasB64 = Buffer.from(
      `[project]\nname = "extras-api"\ndependencies = [\n  "uvicorn[standard]",\n  "fastapi",\n  "pydantic",\n]\n`,
      "utf-8",
    ).toString("base64");

    const extrasFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/py-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "extras-api",
              owner: { login: "py-dev" },
              homepage: "https://extras-api.onrender.com",
              language: "Python",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/py-dev/extras-api/languages") {
        return new Response(JSON.stringify({ Python: 15000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/py-dev/extras-api/contents/pyproject.toml") {
        return new Response(JSON.stringify({ encoding: "base64", content: multilineExtrasB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const extrasResult = await extractMetadataFromUrl("https://extras-api.onrender.com/", {
      authorGithubUsername: "py-dev",
      fetchFn: extrasFetch,
    });
    expect(extrasResult.tags).toEqual(["Python", "FastAPI", "Pydantic", "Render"]);

    // 開発用依存関係（[dependency-groups] dev = ["pytest"]）のみの場合は requirements.txt も確認する
    const devOnlyPyprojectB64 = Buffer.from(
      '[dependency-groups]\ndev = ["pytest>=8.0"]\n',
      "utf-8",
    ).toString("base64");
    const runtimeReqB64 = Buffer.from("fastapi>=0.115.0\npydantic>=2.0\n", "utf-8").toString(
      "base64",
    );

    const devOnlyFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/py-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "dev-only-pyproject",
              owner: { login: "py-dev" },
              homepage: "https://dev-only.onrender.com",
              language: "Python",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/py-dev/dev-only-pyproject/languages") {
        return new Response(JSON.stringify({ Python: 15000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url === "https://api.github.com/repos/py-dev/dev-only-pyproject/contents/pyproject.toml"
      ) {
        return new Response(JSON.stringify({ encoding: "base64", content: devOnlyPyprojectB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url === "https://api.github.com/repos/py-dev/dev-only-pyproject/contents/requirements.txt"
      ) {
        return new Response(JSON.stringify({ encoding: "base64", content: runtimeReqB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const devOnlyResult = await extractMetadataFromUrl("https://dev-only.onrender.com/", {
      authorGithubUsername: "py-dev",
      fetchFn: devOnlyFetch,
    });
    expect(devOnlyResult.tags).toEqual(["Python", "FastAPI", "Pydantic", "Render"]);
  });

  it("editor.p5js.org・package.json・index.html（CDN）から p5.js / Processing / Three.js を抽出し、誤検知と503消去を防ぐ", async () => {
    const noFetch = vi.fn<typeof fetch>();
    expect(
      await extractMetadataFromUrl("https://editor.p5js.org/momijyu/sketches/sample123", {
        fetchFn: noFetch,
      }),
    ).toEqual({
      tags: ["p5.js"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
    expect(noFetch).not.toHaveBeenCalled();

    expect(
      extractTechTagsFromPackageJsonText(
        JSON.stringify({ dependencies: { p5: "^1.11.0", three: "^0.170.0" } }),
      ),
    ).toEqual(["Three.js", "p5.js"]);

    // package.json がない HTML+JS リポでは index.html の CDN script から p5.js / Three.js を抽出する
    const indexHtmlB64 = Buffer.from(
      `<!doctype html>
      <html>
        <head>
          <script src="https://cdn.jsdelivr.net/npm/p5@1.11.2/lib/p5.min.js"></script>
          <script type="module" src="https://unpkg.com/three@0.170.0/build/three.module.js"></script>
        </head>
        <body><script src="/js/sketch.js"></script></body>
      </html>`,
      "utf-8",
    ).toString("base64");

    const cdnFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/creative-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "particle-art",
              owner: { login: "creative-dev" },
              homepage: "https://particle-art.vercel.app",
              language: "JavaScript",
              topics: ["processing"],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/creative-dev/particle-art/languages") {
        return new Response(JSON.stringify({ JavaScript: 5000, HTML: 1200 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/creative-dev/particle-art/contents/package.json") {
        return new Response("not found", { status: 404 });
      }
      if (url === "https://api.github.com/repos/creative-dev/particle-art/contents/index.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: indexHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const cdnExtracted = await extractMetadataFromUrl("https://particle-art.vercel.app/", {
      authorGithubUsername: "creative-dev",
      fetchFn: cdnFetch,
    });
    expect(cdnExtracted.tags).toEqual(["JavaScript", "p5.js", "Three.js", "Processing", "Vercel"]);

    // step5.js 等やコメント内の p5.min.js は誤検出しない
    const falsePositiveHtmlB64 = Buffer.from(
      `<html><head><!-- <script src="p5.min.js"></script> --><script src="/step5.js"></script></head></html>`,
      "utf-8",
    ).toString("base64");
    const falsePositiveFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/creative-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "plain-site",
              owner: { login: "creative-dev" },
              homepage: "https://plain-site.vercel.app",
              language: "JavaScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/creative-dev/plain-site/languages") {
        return new Response(JSON.stringify({ JavaScript: 2000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/creative-dev/plain-site/contents/index.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: falsePositiveHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    const plainExtracted = await extractMetadataFromUrl("https://plain-site.vercel.app/", {
      authorGithubUsername: "creative-dev",
      fetchFn: falsePositiveFetch,
    });
    expect(plainExtracted.tags).toEqual(["JavaScript", "Vercel"]);

    // index.html 取得が 503 の場合は既存の p5.js タグを消さない
    const fake = createMinimalWriteFakeDb({
      url: "https://particle-art.vercel.app/",
      authorGithubUsername: "creative-dev",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "JavaScript", source: "auto" },
        { name: "p5.js", source: "auto" },
        { name: "Vercel", source: "auto" },
      ],
    });
    const html503Fetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/creative-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "particle-art",
              owner: { login: "creative-dev" },
              homepage: "https://particle-art.vercel.app",
              language: "JavaScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/creative-dev/particle-art/languages") {
        return new Response(JSON.stringify({ JavaScript: 5000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/creative-dev/particle-art/contents/index.html") {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://particle-art.vercel.app/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url, opts) =>
          extractMetadataFromUrl(url, { ...opts, fetchFn: html503Fetch }),
      },
    );
    expect(updated.tags).toEqual(["JavaScript", "Manual", "p5.js", "Vercel"]);
  });

  it("editor.p5js.org のルート一致による誤爆を防ぎ、完全一致時でも URL 確定の p5.js タグを最優先する", async () => {
    const repoTechJsonB64 = Buffer.from(
      JSON.stringify({
        dependencies: {
          next: "15.0.0",
          react: "19.0.0",
          express: "4.21.0",
          "drizzle-orm": "0.35.0",
        },
      }),
      "utf-8",
    ).toString("base64");

    const p5HostFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/p5-host-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "other-project",
              owner: { login: "p5-host-dev" },
              homepage: "https://editor.p5js.org/",
              language: "TypeScript",
              topics: [],
              fork: false,
              archived: false,
            },
            {
              name: "exact-sketch-repo",
              owner: { login: "p5-host-dev" },
              homepage: "https://editor.p5js.org/alice/sketches/exact999",
              language: "TypeScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/p5-host-dev/other-project/languages") {
        return new Response(JSON.stringify({ TypeScript: 50000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/p5-host-dev/other-project/contents/package.json") {
        return new Response(JSON.stringify({ encoding: "base64", content: repoTechJsonB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/p5-host-dev/exact-sketch-repo/languages") {
        return new Response(JSON.stringify({ TypeScript: 50000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url === "https://api.github.com/repos/p5-host-dev/exact-sketch-repo/contents/package.json"
      ) {
        return new Response(JSON.stringify({ encoding: "base64", content: repoTechJsonB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    // 別スケッチ URL では homepage が https://editor.p5js.org/ の別リポジトリを採用しない
    const unrelatedSketch = await extractMetadataFromUrl(
      "https://editor.p5js.org/alice/sketches/other123",
      {
        authorGithubUsername: "p5-host-dev",
        fetchFn: p5HostFetch,
      },
    );
    expect(unrelatedSketch.tags).toEqual(["p5.js"]);

    // スケッチ URL が完全一致したリポジトリで 5 件以上の技術が見つかっても p5.js を先頭で維持する
    const exactSketch = await extractMetadataFromUrl(
      "https://editor.p5js.org/alice/sketches/exact999",
      {
        authorGithubUsername: "p5-host-dev",
        fetchFn: p5HostFetch,
      },
    );
    expect(exactSketch.tags).toEqual(["p5.js", "TypeScript", "Next.js", "Express", "React"]);
  });

  it("package.json に技術タグがない場合も index.html を確認し、three.module.min.js の検出とクエリ文字列の除外を行う", async () => {
    const eslintOnlyPkgB64 = Buffer.from(
      JSON.stringify({
        name: "sketch-eslint-only",
        devDependencies: { eslint: "^9.0.0" },
      }),
      "utf-8",
    ).toString("base64");
    const cdnHtmlB64 = Buffer.from(
      `<!doctype html>
      <html>
        <head>
          <script src="https://cdn.example.com/analytics.js?view=/p5.js"></script>
          <script type="module" src="https://cdn.example.com/three.module.min.js"></script>
        </head>
      </html>`,
      "utf-8",
    ).toString("base64");

    const eslintFallbackFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/cdn-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "eslint-cdn-sketch",
              owner: { login: "cdn-dev" },
              homepage: "https://eslint-cdn-sketch.vercel.app",
              language: "JavaScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/cdn-dev/eslint-cdn-sketch/languages") {
        return new Response(JSON.stringify({ JavaScript: 12000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/cdn-dev/eslint-cdn-sketch/contents/package.json") {
        return new Response(JSON.stringify({ encoding: "base64", content: eslintOnlyPkgB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/cdn-dev/eslint-cdn-sketch/contents/index.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: cdnHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const result = await extractMetadataFromUrl("https://eslint-cdn-sketch.vercel.app/", {
      authorGithubUsername: "cdn-dev",
      fetchFn: eslintFallbackFetch,
    });
    expect(result.tags).toEqual(["JavaScript", "Three.js", "Vercel"]);
  });

  it("package.json で Vite 等を検出しても index.html を併用統合し、index.html 503 時は取得済み・既存タグを保護する", async () => {
    const viteThreePkgB64 = Buffer.from(
      JSON.stringify({
        name: "vite-p5-cdn-sketch",
        dependencies: { three: "^0.170.0" },
        devDependencies: { eslint: "^9.0.0", vite: "^6.0.0" },
      }),
      "utf-8",
    ).toString("base64");
    const p5AndThreeHtmlB64 = Buffer.from(
      `<!doctype html>
      <html>
        <head>
          <script src="https://cdn.jsdelivr.net/npm/p5@1.11.0/lib/p5.min.js"></script>
          <script type="module" src="https://cdn.example.com/three.module.min.js"></script>
        </head>
      </html>`,
      "utf-8",
    ).toString("base64");

    const mergedFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/hybrid-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "vite-p5-cdn",
              owner: { login: "hybrid-dev" },
              homepage: "https://vite-p5-cdn.vercel.app",
              language: "JavaScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/hybrid-dev/vite-p5-cdn/languages") {
        return new Response(JSON.stringify({ JavaScript: 15000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/hybrid-dev/vite-p5-cdn/contents/package.json") {
        return new Response(JSON.stringify({ encoding: "base64", content: viteThreePkgB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/hybrid-dev/vite-p5-cdn/contents/index.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: p5AndThreeHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const mergedResult = await extractMetadataFromUrl("https://vite-p5-cdn.vercel.app/", {
      authorGithubUsername: "hybrid-dev",
      fetchFn: mergedFetch,
    });
    expect(mergedResult.tags).toEqual(["JavaScript", "Three.js", "Vite", "p5.js", "Vercel"]);

    // index.html 取得が 503 で失敗しても、package.json 由来の取得済みタグと既存 p5.js タグの両方を維持する
    const viteOnlyPkgB64 = Buffer.from(
      JSON.stringify({
        name: "vite-p5-cdn-sketch",
        devDependencies: { eslint: "^9.0.0", vite: "^6.0.0" },
      }),
      "utf-8",
    ).toString("base64");
    const html503WithPkgFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/hybrid-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "vite-p5-cdn",
              owner: { login: "hybrid-dev" },
              homepage: "https://vite-p5-cdn.vercel.app",
              language: "JavaScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/hybrid-dev/vite-p5-cdn/languages") {
        return new Response(JSON.stringify({ JavaScript: 15000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/hybrid-dev/vite-p5-cdn/contents/package.json") {
        return new Response(JSON.stringify({ encoding: "base64", content: viteOnlyPkgB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/hybrid-dev/vite-p5-cdn/contents/index.html") {
        return new Response("service unavailable", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    });

    const partialExtracted = await extractMetadataFromUrl("https://vite-p5-cdn.vercel.app/", {
      authorGithubUsername: "hybrid-dev",
      fetchFn: html503WithPkgFetch,
    });
    expect(partialExtracted.tags).toEqual(["JavaScript", "Vite", "Vercel"]);

    const fake = createMinimalWriteFakeDb({
      url: "https://vite-p5-cdn.vercel.app/",
      authorGithubUsername: "hybrid-dev",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "JavaScript", source: "auto" },
        { name: "Vite", source: "auto" },
        { name: "p5.js", source: "auto" },
        { name: "Vercel", source: "auto" },
      ],
    });
    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://vite-p5-cdn.vercel.app/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url, opts) =>
          extractMetadataFromUrl(url, { ...opts, fetchFn: html503WithPkgFetch }),
      },
    );
    expect(updated.tags).toEqual(["JavaScript", "Manual", "p5.js", "Vercel", "Vite"]);
  });

  it("JavaScript主体のPython混在リポでrequirements.txtとtemplates配下のJinja2テンプレートを抽出し、503時は既存タグを保護する", async () => {
    const reqB64 = Buffer.from("Flask>=3.0,<4.0\n", "utf-8").toString("base64");
    const hanabiHtmlB64 = Buffer.from(
      `<!doctype html>
      <html lang="ja">
        <body>
          <script src="{{ url_for('static', filename='lib/p5.min.js') }}"></script>
          <script src="{{ url_for('static', filename='script.js') }}"></script>
        </body>
      </html>`,
      "utf-8",
    ).toString("base64");
    const loginHtmlB64 = Buffer.from(
      `<!doctype html>
      <html>
        <body>
          <script src="{{ url_for('static', filename='analytics.js') }}?view=/p5.js"></script>
        </body>
      </html>`,
      "utf-8",
    ).toString("base64");

    const hybridFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/flask-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "hibana",
              owner: { login: "flask-dev" },
              homepage: "https://flask-dev-hibana.vercel.app",
              language: "JavaScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/flask-dev/hibana/languages") {
        return new Response(JSON.stringify({ JavaScript: 3197, HTML: 1554, Python: 651 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/flask-dev/hibana/contents/requirements.txt") {
        return new Response(JSON.stringify({ encoding: "base64", content: reqB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/flask-dev/hibana/contents/templates") {
        return new Response(
          JSON.stringify([
            { type: "file", name: "hanabi.html", path: "templates/hanabi.html" },
            { type: "file", name: "login.html", path: "templates/login.html" },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/flask-dev/hibana/contents/templates/hanabi.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: hanabiHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/flask-dev/hibana/contents/templates/login.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: loginHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const extracted = await extractMetadataFromUrl("https://flask-dev-hibana.vercel.app/login/", {
      authorGithubUsername: "flask-dev",
      fetchFn: hybridFetch,
    });
    expect(extracted.tags).toEqual(["JavaScript", "Flask", "p5.js", "Vercel", "HTML"]);

    // クエリ偽陽性だけの login.html では p5.js を誤検出しない
    const loginOnlyFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/flask-dev/hibana/contents/templates") {
        return new Response(
          JSON.stringify([{ type: "file", name: "login.html", path: "templates/login.html" }]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return hybridFetch(input);
    });
    const loginOnlyExtracted = await extractMetadataFromUrl(
      "https://flask-dev-hibana.vercel.app/login/",
      {
        authorGithubUsername: "flask-dev",
        fetchFn: loginOnlyFetch,
      },
    );
    expect(loginOnlyExtracted.tags).toEqual(["JavaScript", "Flask", "Vercel", "HTML", "Python"]);

    // templates 取得が 503 で失敗した場合は取得済みの Flask と既存 p5.js タグを両方保護する
    const templates503Fetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/flask-dev/hibana/contents/templates") {
        return new Response("service unavailable", { status: 503 });
      }
      return hybridFetch(input);
    });
    const fake = createMinimalWriteFakeDb({
      url: "https://flask-dev-hibana.vercel.app/login/",
      authorGithubUsername: "flask-dev",
      tags: [
        { name: "Manual", source: "manual" },
        { name: "JavaScript", source: "auto" },
        { name: "Flask", source: "auto" },
        { name: "p5.js", source: "auto" },
        { name: "Vercel", source: "auto" },
      ],
    });
    const updated = await updatePost(
      SAMPLE_POST_ID,
      {
        url: "https://flask-dev-hibana.vercel.app/login/",
        authorDiscordId: SAMPLE_OWNER_ID,
      },
      fake.db,
      {
        extractMetadata: (url, opts) =>
          extractMetadataFromUrl(url, { ...opts, fetchFn: templates503Fetch }),
      },
    );
    expect(updated.tags).toEqual(["Manual", "Flask", "JavaScript", "p5.js", "Vercel", "HTML"]);
  });

  it("Pythonが6位以下かつルートindex.htmlが存在してもtemplatesを解析し、Jinjaコメント除外と#付きファイル名に対応する", async () => {
    const reqB64 = Buffer.from("Flask>=3.0,<4.0\n", "utf-8").toString("base64");
    const rootIndexB64 = Buffer.from(
      `<!doctype html><html><head><title>Top</title></head><body></body></html>`,
      "utf-8",
    ).toString("base64");
    const jinjaCommentOnlyHtmlB64 = Buffer.from(
      `<!doctype html>
      <html>
        <body>
          {# <script src="{{ url_for('static', filename='lib/p5.min.js') }}"></script> #}
        </body>
      </html>`,
      "utf-8",
    ).toString("base64");
    const hashFilenameHtmlB64 = Buffer.from(
      `<!doctype html>
      <html>
        <body>
          <script src="{{ url_for('static', filename='lib/p5.min.js') }}"></script>
        </body>
      </html>`,
      "utf-8",
    ).toString("base64");

    const sixLangFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("https://api.github.com/users/polyglot-dev/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "polyglot-sketch",
              owner: { login: "polyglot-dev" },
              homepage: "https://polyglot-sketch.vercel.app",
              language: "TypeScript",
              topics: [],
              fork: false,
              archived: false,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/polyglot-dev/polyglot-sketch/languages") {
        return new Response(
          JSON.stringify({
            TypeScript: 20000,
            JavaScript: 15000,
            CSS: 10000,
            HTML: 5000,
            Shell: 2000,
            Python: 500,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/polyglot-dev/polyglot-sketch/contents/index.html") {
        return new Response(JSON.stringify({ encoding: "base64", content: rootIndexB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url ===
        "https://api.github.com/repos/polyglot-dev/polyglot-sketch/contents/requirements.txt"
      ) {
        return new Response(JSON.stringify({ encoding: "base64", content: reqB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/polyglot-dev/polyglot-sketch/contents/templates") {
        return new Response(
          JSON.stringify([
            { type: "file", name: "commented.html", path: "templates/commented.html" },
            { type: "file", name: "sketch#1.html", path: "templates/sketch#1.html" },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url ===
        "https://api.github.com/repos/polyglot-dev/polyglot-sketch/contents/templates/commented.html"
      ) {
        return new Response(
          JSON.stringify({ encoding: "base64", content: jinjaCommentOnlyHtmlB64 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url ===
        "https://api.github.com/repos/polyglot-dev/polyglot-sketch/contents/templates/sketch%231.html"
      ) {
        return new Response(JSON.stringify({ encoding: "base64", content: hashFilenameHtmlB64 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const extracted = await extractMetadataFromUrl("https://polyglot-sketch.vercel.app/", {
      authorGithubUsername: "polyglot-dev",
      fetchFn: sixLangFetch,
    });
    expect(extracted.tags).toEqual(["TypeScript", "Flask", "p5.js", "Vercel", "JavaScript"]);

    // Jinja コメントのみのテンプレートでは p5.js を誤検出しない
    const commentOnlyFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/polyglot-dev/polyglot-sketch/contents/templates") {
        return new Response(
          JSON.stringify([
            { type: "file", name: "commented.html", path: "templates/commented.html" },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return sixLangFetch(input);
    });
    const commentOnlyExtracted = await extractMetadataFromUrl(
      "https://polyglot-sketch.vercel.app/",
      {
        authorGithubUsername: "polyglot-dev",
        fetchFn: commentOnlyFetch,
      },
    );
    expect(commentOnlyExtracted.tags).toEqual([
      "TypeScript",
      "Flask",
      "Vercel",
      "JavaScript",
      "CSS",
    ]);
  });

  it("allowPublicWebFetch 有効時は Vercel / GitHub Pages / 一般公開 HTTPS URL から OGP 画像と技術タグを抽出し、Web 取得失敗時も GitHub 解析と既存 OGP を維持する", async () => {
    const publicFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url === "https://momijyu-hibana.vercel.app/login/") {
        return new Response(
          `<html><head><meta property="og:image" content="/og-cover.png" /><script src="/_next/static/chunks/app.js"></script></head><body><script id="__NEXT_DATA__" type="application/json">{}</script></body></html>`,
          {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "X-Vercel-Id": "hnd1::1",
            },
          },
        );
      }
      if (url === "https://alice.github.io/my-game/") {
        return new Response(
          `<html><head><meta name="twitter:image" content="https://cdn.alice.dev/game-og.png" /></head></html>`,
          {
            status: 200,
            headers: { "Content-Type": "text/html" },
          },
        );
      }
      if (url === "https://api.github.com/repos/alice/my-game/languages") {
        return new Response(JSON.stringify({ TypeScript: 12000 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Forbidden", { status: 403 });
    });

    const vercelExtracted = await extractMetadataFromUrl(
      "https://momijyu-hibana.vercel.app/login/",
      {
        allowPublicWebFetch: true,
        resolveDnsIps: async () => ["76.76.21.21"],
        fetchFn: publicFetch,
      },
    );
    expect(vercelExtracted).toEqual({
      tags: ["Next.js", "Vercel"],
      ogpImageUrl: "https://momijyu-hibana.vercel.app/og-cover.png",
    });

    const pagesExtracted = await extractMetadataFromUrl("https://alice.github.io/my-game/", {
      allowPublicWebFetch: true,
      resolveDnsIps: async () => ["185.199.108.153"],
      fetchFn: publicFetch,
    });
    expect(pagesExtracted).toEqual({
      tags: ["TypeScript", "GitHub Pages"],
      ogpImageUrl: "https://cdn.alice.dev/game-og.png",
    });

    // 一般サイトの HTTP 403 / DNS Rebinding 失敗時も例外にせず既存 OGP 保護とホスティング・GitHub 抽出を継続する
    const blockedDnsExtracted = await extractMetadataFromUrl("https://blocked-app.vercel.app/", {
      allowPublicWebFetch: true,
      resolveDnsIps: async () => ["127.0.0.1"],
      fetchFn: publicFetch,
    });
    expect(blockedDnsExtracted).toEqual({
      tags: ["Vercel"],
      ogpImageUrl: null,
      preserveExistingAutoTags: true,
      preserveExistingOgp: true,
    });
  });

  it("createPost の既定抽出経路（Workers 環境模擬）で一般公開 Vercel URL から OGP 画像と技術タグを自動保存する", async () => {
    const fake = createMinimalWriteFakeDb();
    const originalFetch = globalThis.fetch;
    const originalWebSocketPair = (globalThis as { WebSocketPair?: unknown }).WebSocketPair;

    (globalThis as { WebSocketPair?: unknown }).WebSocketPair = class MockWebSocketPair {};
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        `<html><head><meta property="og:image" content="https://cdn.showcase.dev/preview.jpg" /><script src="/_next/static/main.js"></script></head><body><script id="__NEXT_DATA__" type="application/json">{}</script></body></html>`,
        {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "X-Vercel-Id": "hnd1::2",
          },
        },
      ),
    );

    try {
      const created = await createPost(
        {
          title: "OGP自動取得テスト作品",
          url: "https://public-showcase.vercel.app/",
          comment: "OGP自動保存",
          status: "published",
          tags: ["Portfolio"],
          authorDiscordId: SAMPLE_OWNER_ID,
        },
        fake.db,
      );

      expect(created.ogpImageUrl).toBe("https://cdn.showcase.dev/preview.jpg");
      expect(created.tags).toEqual(["Portfolio", "Next.js", "Vercel"]);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalWebSocketPair === undefined) {
        delete (globalThis as { WebSocketPair?: unknown }).WebSocketPair;
      } else {
        (globalThis as { WebSocketPair?: unknown }).WebSocketPair = originalWebSocketPair;
      }
    }
  });
});

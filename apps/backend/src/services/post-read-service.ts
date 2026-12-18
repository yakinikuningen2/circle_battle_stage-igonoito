import {
  authorPostsListResponseSchema,
  buildGitHubProfileUrl,
  buildXProfileUrl,
  ownedPostResponseSchema,
  postResponseSchema,
  postsListResponseSchema,
  type AuthorPostsListResponse,
  type OwnedPostResponse,
  type PostResponse,
  type PostStatus,
  type PostsListResponse,
  type PublicPostAuthor,
} from "@logeek/shared";
import { asc, desc, eq } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { authors, postTags, posts, tags, type PostTagSource } from "../db/schema";
import { AppError } from "../errors/app-error";

export const DEFAULT_AUTHOR_POSTS_LIMIT = 25;
export const MAX_AUTHOR_POSTS_LIMIT = 25;

export interface JoinedPostTagRow {
  prompt?: PostResponse["prompt"] | null;
  team?: PostResponse["team"] | null;
  id: string;
  title: string;
  url: string;
  comment: string;
  status: PostStatus;
  ogpImageUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
  tagName: string | null;
  authorDisplayName?: string | null;
  authorGithubUsername?: string | null;
  authorXUsername?: string | null;
}

export interface JoinedOwnedPostTagRow extends JoinedPostTagRow {
  authorDiscordId: string;
  tagSource: PostTagSource | null;
}

export interface PostReadRepository {
  findPublicPostRowsById?: (postId: string) => Promise<JoinedPostTagRow[]>;
  findLatestPostRows: () => Promise<JoinedPostTagRow[]>;
  findAuthorPostRows?: (authorDiscordId: string, limit?: number) => Promise<JoinedPostTagRow[]>;
  findPostRowsById?: (postId: string) => Promise<JoinedOwnedPostTagRow[]>;
}

export interface PostReadService {
  getPublicPostById?: (postId: string) => Promise<PostResponse>;
  listPosts: () => Promise<PostsListResponse>;
  listPostsByAuthor?: (authorDiscordId: string, limit?: number) => Promise<AuthorPostsListResponse>;
  getOwnedPostById?: (postId: string, authorDiscordId: string) => Promise<OwnedPostResponse>;
}

export interface AuthorPostReadService {
  listPostsByAuthor: (authorDiscordId: string, limit?: number) => Promise<AuthorPostsListResponse>;
  getOwnedPostById: (postId: string, authorDiscordId: string) => Promise<OwnedPostResponse>;
}

const normalizeAuthorPostsLimit = (limit?: number): number => {
  if (limit === undefined) return DEFAULT_AUTHOR_POSTS_LIMIT;
  return Math.max(1, Math.min(Math.trunc(limit), MAX_AUTHOR_POSTS_LIMIT));
};

export const buildLatestPostsQuery = (db: Database) => {
  return db
    .select({
      id: posts.id,
      prompt: posts.prompt,
      team: posts.team,
      title: posts.title,
      url: posts.url,
      comment: posts.comment,
      status: posts.status,
      ogpImageUrl: posts.ogpImageUrl,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      tagName: tags.name,
    })
    .from(posts)
    .leftJoin(postTags, eq(posts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .orderBy(desc(posts.createdAt), desc(posts.id), asc(tags.name));
};

export const buildLatestPostsWithAuthorsQuery = (db: Database) => {
  return db
    .select({
      id: posts.id,
      prompt: posts.prompt,
      team: posts.team,
      title: posts.title,
      url: posts.url,
      comment: posts.comment,
      status: posts.status,
      ogpImageUrl: posts.ogpImageUrl,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      tagName: tags.name,
      authorDisplayName: authors.displayName,
      authorGithubUsername: authors.githubUsername,
      authorXUsername: authors.xUsername,
    })
    .from(posts)
    .leftJoin(authors, eq(posts.authorDiscordId, authors.discordUserId))
    .leftJoin(postTags, eq(posts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .orderBy(desc(posts.createdAt), desc(posts.id), asc(tags.name));
};

/**
 * 本人の作品を DB 側で作品単位に件数制限（limit + 1 で次ページ有無も判定）してから
 * post_tags / tags を LEFT JOIN する。JOIN 後の単純 LIMIT によるタグ欠落を防ぐ。
 */
export const buildAuthorPostsQuery = (
  db: Database,
  authorDiscordId: string,
  limit: number = DEFAULT_AUTHOR_POSTS_LIMIT,
) => {
  const safeLimit = normalizeAuthorPostsLimit(limit);
  const limitedPosts = db
    .select({
      id: posts.id,
      prompt: posts.prompt,
      team: posts.team,
      title: posts.title,
      url: posts.url,
      comment: posts.comment,
      status: posts.status,
      ogpImageUrl: posts.ogpImageUrl,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
    })
    .from(posts)
    .where(eq(posts.authorDiscordId, authorDiscordId))
    .orderBy(desc(posts.createdAt), desc(posts.id))
    .limit(safeLimit + 1)
    .as("author_posts");

  return db
    .select({
      id: limitedPosts.id,
      prompt: limitedPosts.prompt,
      team: limitedPosts.team,
      title: limitedPosts.title,
      url: limitedPosts.url,
      comment: limitedPosts.comment,
      status: limitedPosts.status,
      ogpImageUrl: limitedPosts.ogpImageUrl,
      createdAt: limitedPosts.createdAt,
      updatedAt: limitedPosts.updatedAt,
      tagName: tags.name,
    })
    .from(limitedPosts)
    .leftJoin(postTags, eq(limitedPosts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .orderBy(desc(limitedPosts.createdAt), desc(limitedPosts.id), asc(tags.name));
};

export const buildPostByIdWithAuthorQuery = (db: Database, postId: string) => {
  return db
    .select({
      id: posts.id,
      prompt: posts.prompt,
      team: posts.team,
      title: posts.title,
      url: posts.url,
      comment: posts.comment,
      status: posts.status,
      ogpImageUrl: posts.ogpImageUrl,
      authorDiscordId: posts.authorDiscordId,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      tagName: tags.name,
      tagSource: postTags.source,
    })
    .from(posts)
    .leftJoin(postTags, eq(posts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .where(eq(posts.id, postId))
    .orderBy(asc(tags.name));
};

const isMissingAuthorsAccessError = (error: unknown): boolean => {
  const candidates: unknown[] = [
    error,
    typeof error === "object" && error !== null ? (error as { cause?: unknown }).cause : undefined,
  ];
  return candidates.some((candidate) => {
    if (typeof candidate !== "object" || candidate === null) return false;
    const code = (candidate as { code?: unknown }).code;
    return code === "42501" || code === "42P01";
  });
};

export const createDrizzlePostReadRepository = (
  getDatabase: () => Database = getDb,
): Required<PostReadRepository> => ({
  findPublicPostRowsById: async (postId) => {
    const db = getDatabase();
    try {
      return await buildLatestPostsWithAuthorsQuery(db).where(eq(posts.id, postId));
    } catch (error: unknown) {
      if (isMissingAuthorsAccessError(error)) {
        return buildLatestPostsQuery(db).where(eq(posts.id, postId));
      }
      throw error;
    }
  },
  findLatestPostRows: async () => {
    const db = getDatabase();
    try {
      return await buildLatestPostsWithAuthorsQuery(db);
    } catch (error: unknown) {
      if (isMissingAuthorsAccessError(error)) {
        return buildLatestPostsQuery(db);
      }
      throw error;
    }
  },
  findAuthorPostRows: async (authorDiscordId: string, limit?: number) => {
    const db = getDatabase();
    return buildAuthorPostsQuery(db, authorDiscordId, limit);
  },
  findPostRowsById: async (postId: string) => {
    const db = getDatabase();
    return buildPostByIdWithAuthorQuery(db, postId);
  },
});

interface GroupedPostAccumulator {
  prompt?: PostResponse["prompt"];
  team?: PostResponse["team"];
  id: string;
  title: string;
  url: string;
  comment: string;
  status: PostStatus;
  tags: string[];
  ogpImageUrl: string | null;
  author?: PublicPostAuthor | null;
  createdAt: string;
  updatedAt: string;
}

const resolveJoinedRowAuthor = (row: JoinedPostTagRow): PublicPostAuthor | undefined => {
  if (typeof row.authorDisplayName !== "string" || row.authorDisplayName.trim().length === 0) {
    return undefined;
  }
  return {
    displayName: row.authorDisplayName,
    githubUrl: buildGitHubProfileUrl(row.authorGithubUsername ?? null),
    xUrl: buildXProfileUrl(row.authorXUsername ?? null),
  };
};

const groupJoinedPostRows = (rows: JoinedPostTagRow[]): GroupedPostAccumulator[] => {
  const postsById = new Map<string, GroupedPostAccumulator>();

  for (const row of rows) {
    let entry = postsById.get(row.id);
    if (!entry) {
      const author = resolveJoinedRowAuthor(row);
      entry = {
        id: row.id,
        title: row.title,
        ...(row.prompt ? { prompt: row.prompt } : {}),
        ...(row.team ? { team: row.team } : {}),
        url: row.url,
        comment: row.comment,
        status: row.status,
        tags: [],
        ogpImageUrl: row.ogpImageUrl,
        ...(author !== undefined ? { author } : {}),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
      postsById.set(row.id, entry);
    }

    if (row.tagName !== null && !entry.tags.includes(row.tagName)) {
      entry.tags.push(row.tagName);
    }
  }

  return Array.from(postsById.values());
};

export const createPostReadService = (
  repository: PostReadRepository = createDrizzlePostReadRepository(),
): Required<PostReadService> => ({
  getPublicPostById: async (postId) => {
    if (!repository.findPublicPostRowsById) {
      throw new Error("公開作品取得リポジトリが構成されていません");
    }
    const rows = await repository.findPublicPostRowsById(postId);
    if (rows.length === 0) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }
    return postResponseSchema.parse(groupJoinedPostRows(rows)[0]);
  },
  listPosts: async () => {
    const joinedRows = await repository.findLatestPostRows();
    if (joinedRows.length === 0) {
      return { posts: [] };
    }

    const mappedPosts = groupJoinedPostRows(joinedRows);
    return postsListResponseSchema.parse({ posts: mappedPosts });
  },
  listPostsByAuthor: async (authorDiscordId: string, limit?: number) => {
    if (!repository.findAuthorPostRows) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "投稿者別一覧の取得リポジトリが構成されていません",
      });
    }
    const safeLimit = normalizeAuthorPostsLimit(limit);
    const joinedRows = await repository.findAuthorPostRows(authorDiscordId, safeLimit);
    if (joinedRows.length === 0) {
      return { posts: [], hasMore: false };
    }

    const mappedPosts = groupJoinedPostRows(joinedRows);
    const hasMore = mappedPosts.length > safeLimit;
    return authorPostsListResponseSchema.parse({
      posts: mappedPosts.slice(0, safeLimit),
      hasMore,
    });
  },
  getOwnedPostById: async (postId: string, authorDiscordId: string) => {
    if (!repository.findPostRowsById) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "所有作品取得リポジトリが構成されていません",
      });
    }
    const joinedRows = await repository.findPostRowsById(postId);
    if (joinedRows.length === 0) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }
    if (joinedRows[0]?.authorDiscordId !== authorDiscordId) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "この作品を操作する権限がありません",
      });
    }

    const mappedPosts = groupJoinedPostRows(joinedRows);
    const manualTags: string[] = [];
    for (const row of joinedRows) {
      if (row.tagName !== null && row.tagSource === "manual" && !manualTags.includes(row.tagName)) {
        manualTags.push(row.tagName);
      }
    }

    return ownedPostResponseSchema.parse({
      ...mappedPosts[0],
      manualTags,
    });
  },
});

export const defaultPostReadService = createPostReadService();

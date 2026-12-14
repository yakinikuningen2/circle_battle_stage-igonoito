import {
  postResponseSchema,
  postsListResponseSchema,
  type PostResponse,
  type PostStatus,
  type PostsListResponse,
} from "@logeek/shared";
import { asc, desc, eq } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { postTags, posts, tags } from "../db/schema";
import { AppError } from "../errors/app-error";

export interface JoinedPostTagRow {
  id: string;
  title: string;
  url: string;
  comment: string;
  status: PostStatus;
  ogpImageUrl: string | null;
  createdAt: Date;
  updatedAt: Date;
  tagName: string | null;
}

export interface JoinedOwnedPostTagRow extends JoinedPostTagRow {
  authorDiscordId: string;
}

export interface PostReadRepository {
  findLatestPostRows: () => Promise<JoinedPostTagRow[]>;
  findAuthorPostRows?: (authorDiscordId: string) => Promise<JoinedPostTagRow[]>;
  findPostRowsById?: (postId: string) => Promise<JoinedOwnedPostTagRow[]>;
}

export interface PostReadService {
  listPosts: () => Promise<PostsListResponse>;
  listPostsByAuthor?: (authorDiscordId: string) => Promise<PostsListResponse>;
  getOwnedPostById?: (postId: string, authorDiscordId: string) => Promise<PostResponse>;
}

export interface AuthorPostReadService {
  listPostsByAuthor: (authorDiscordId: string) => Promise<PostsListResponse>;
  getOwnedPostById: (postId: string, authorDiscordId: string) => Promise<PostResponse>;
}

export const buildLatestPostsQuery = (db: Database) => {
  return db
    .select({
      id: posts.id,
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

export const buildAuthorPostsQuery = (db: Database, authorDiscordId: string) => {
  return db
    .select({
      id: posts.id,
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
    .where(eq(posts.authorDiscordId, authorDiscordId))
    .orderBy(desc(posts.createdAt), desc(posts.id), asc(tags.name));
};

export const buildPostByIdWithAuthorQuery = (db: Database, postId: string) => {
  return db
    .select({
      id: posts.id,
      title: posts.title,
      url: posts.url,
      comment: posts.comment,
      status: posts.status,
      ogpImageUrl: posts.ogpImageUrl,
      authorDiscordId: posts.authorDiscordId,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      tagName: tags.name,
    })
    .from(posts)
    .leftJoin(postTags, eq(posts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .where(eq(posts.id, postId))
    .orderBy(asc(tags.name));
};

export const createDrizzlePostReadRepository = (
  getDatabase: () => Database = getDb,
): Required<PostReadRepository> => ({
  findLatestPostRows: async () => {
    const db = getDatabase();
    return buildLatestPostsQuery(db);
  },
  findAuthorPostRows: async (authorDiscordId: string) => {
    const db = getDatabase();
    return buildAuthorPostsQuery(db, authorDiscordId);
  },
  findPostRowsById: async (postId: string) => {
    const db = getDatabase();
    return buildPostByIdWithAuthorQuery(db, postId);
  },
});

interface GroupedPostAccumulator {
  id: string;
  title: string;
  url: string;
  comment: string;
  status: PostStatus;
  tags: string[];
  ogpImageUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

const groupJoinedPostRows = (rows: JoinedPostTagRow[]): GroupedPostAccumulator[] => {
  const postsById = new Map<string, GroupedPostAccumulator>();

  for (const row of rows) {
    let entry = postsById.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        title: row.title,
        url: row.url,
        comment: row.comment,
        status: row.status,
        tags: [],
        ogpImageUrl: row.ogpImageUrl,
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
): PostReadService & AuthorPostReadService => ({
  listPosts: async () => {
    const joinedRows = await repository.findLatestPostRows();
    if (joinedRows.length === 0) {
      return { posts: [] };
    }

    const mappedPosts = groupJoinedPostRows(joinedRows);
    return postsListResponseSchema.parse({ posts: mappedPosts });
  },
  listPostsByAuthor: async (authorDiscordId: string) => {
    if (!repository.findAuthorPostRows) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "投稿者別一覧の取得リポジトリが構成されていません",
      });
    }
    const joinedRows = await repository.findAuthorPostRows(authorDiscordId);
    if (joinedRows.length === 0) {
      return { posts: [] };
    }

    const mappedPosts = groupJoinedPostRows(joinedRows);
    return postsListResponseSchema.parse({ posts: mappedPosts });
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
    return postResponseSchema.parse(mappedPosts[0]);
  },
});

export const defaultPostReadService = createPostReadService();

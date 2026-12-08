import { postsListResponseSchema, type PostStatus, type PostsListResponse } from "@logeek/shared";
import { asc, desc, eq } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { postTags, posts, tags } from "../db/schema";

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

export interface PostReadRepository {
  findLatestPostRows: () => Promise<JoinedPostTagRow[]>;
}

export interface PostReadService {
  listPosts: () => Promise<PostsListResponse>;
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

export const createDrizzlePostReadRepository = (
  getDatabase: () => Database = getDb,
): PostReadRepository => ({
  findLatestPostRows: async () => {
    const db = getDatabase();
    return buildLatestPostsQuery(db);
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
): PostReadService => ({
  listPosts: async () => {
    const joinedRows = await repository.findLatestPostRows();
    if (joinedRows.length === 0) {
      return { posts: [] };
    }

    const mappedPosts = groupJoinedPostRows(joinedRows);
    return postsListResponseSchema.parse({ posts: mappedPosts });
  },
});

export const defaultPostReadService = createPostReadService();

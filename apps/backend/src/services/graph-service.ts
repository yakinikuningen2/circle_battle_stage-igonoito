import {
  GRAPH_LATEST_POST_LIMIT,
  GRAPH_RANDOM_POST_LIMIT,
  graphResponseSchema,
  type GraphPost,
  type GraphResponse,
  type PostStatus,
} from "@logeek/shared";
import { asc, desc, eq, notInArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { getDb, type Database } from "../db/client";
import { postTags, posts, tags } from "../db/schema";

export interface JoinedGraphPostRow {
  id: string;
  title: string;
  url: string;
  status: PostStatus;
  createdAt: Date;
  updatedAt: Date;
  tagName: string | null;
  selectionBucket?: number;
}

export interface GraphRepository {
  findGraphPostRows: () => Promise<JoinedGraphPostRow[]>;
}

export interface GraphService {
  getGraph: () => Promise<GraphResponse>;
}

export interface SelectGraphPostsOptions {
  latestLimit?: number;
  randomLimit?: number;
  randomFn?: () => number;
}

/**
 * グラフ描画用に「最新50件＋過去作ランダム50件（計最大100件）」の最小項目を取得する単一クエリを構築する。
 */
export const buildGraphPostsQuery = (db: Database) => {
  const latestPosts = db.$with("latest_posts").as(
    db
      .select({
        id: posts.id,
        title: posts.title,
        url: posts.url,
        status: posts.status,
        createdAt: posts.createdAt,
        updatedAt: posts.updatedAt,
        selectionBucket: sql<number>`0`.as("selection_bucket"),
      })
      .from(posts)
      .orderBy(desc(posts.createdAt), desc(posts.id))
      .limit(GRAPH_LATEST_POST_LIMIT),
  );

  const olderRandomPosts = db.$with("older_random_posts").as(
    db
      .select({
        id: posts.id,
        title: posts.title,
        url: posts.url,
        status: posts.status,
        createdAt: posts.createdAt,
        updatedAt: posts.updatedAt,
        selectionBucket: sql<number>`1`.as("selection_bucket"),
      })
      .from(posts)
      .where(notInArray(posts.id, db.select({ id: latestPosts.id }).from(latestPosts)))
      .orderBy(sql`random()`)
      .limit(GRAPH_RANDOM_POST_LIMIT),
  );

  const selectedPosts = db.$with("selected_posts").as(
    unionAll(
      db
        .select({
          id: latestPosts.id,
          title: latestPosts.title,
          url: latestPosts.url,
          status: latestPosts.status,
          createdAt: latestPosts.createdAt,
          updatedAt: latestPosts.updatedAt,
          selectionBucket: latestPosts.selectionBucket,
        })
        .from(latestPosts),
      db
        .select({
          id: olderRandomPosts.id,
          title: olderRandomPosts.title,
          url: olderRandomPosts.url,
          status: olderRandomPosts.status,
          createdAt: olderRandomPosts.createdAt,
          updatedAt: olderRandomPosts.updatedAt,
          selectionBucket: olderRandomPosts.selectionBucket,
        })
        .from(olderRandomPosts),
    ),
  );

  return db
    .with(latestPosts, olderRandomPosts, selectedPosts)
    .select({
      id: selectedPosts.id,
      title: selectedPosts.title,
      url: selectedPosts.url,
      status: selectedPosts.status,
      createdAt: selectedPosts.createdAt,
      updatedAt: selectedPosts.updatedAt,
      selectionBucket: selectedPosts.selectionBucket,
      tagName: tags.name,
    })
    .from(selectedPosts)
    .leftJoin(postTags, eq(selectedPosts.id, postTags.postId))
    .leftJoin(tags, eq(postTags.tagId, tags.id))
    .orderBy(
      asc(selectedPosts.selectionBucket),
      desc(selectedPosts.createdAt),
      desc(selectedPosts.id),
      asc(tags.name),
    );
};

export const createDrizzleGraphRepository = (
  getDatabase: () => Database = getDb,
): GraphRepository => ({
  findGraphPostRows: async () => {
    const db = getDatabase();
    return buildGraphPostsQuery(db);
  },
});

const groupJoinedGraphRows = (rows: JoinedGraphPostRow[]): GraphPost[] => {
  const postsById = new Map<string, GraphPost>();

  for (const row of rows) {
    let entry = postsById.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        title: row.title,
        url: row.url,
        status: row.status,
        tags: [],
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

const comparePostsDesc = (a: GraphPost, b: GraphPost): number => {
  const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (Number.isFinite(timeDiff) && timeDiff !== 0) {
    return timeDiff;
  }
  const isoDiff = b.createdAt.localeCompare(a.createdAt);
  if (isoDiff !== 0) {
    return isoDiff;
  }
  return b.id.localeCompare(a.id);
};

/**
 * 作品一覧から最新 N 件と、残りの過去作から重複なしランダム M 件を抽出する。
 */
export const selectGraphPosts = (
  postsInput: readonly GraphPost[],
  options: SelectGraphPostsOptions = {},
): GraphPost[] => {
  const latestLimit = Math.max(0, options.latestLimit ?? GRAPH_LATEST_POST_LIMIT);
  const randomLimit = Math.max(0, options.randomLimit ?? GRAPH_RANDOM_POST_LIMIT);
  const randomFn = options.randomFn ?? Math.random;

  if (postsInput.length === 0) {
    return [];
  }

  // 万一同一IDが重複入力されても1件に正規化する
  const uniqueById = new Map<string, GraphPost>();
  for (const post of postsInput) {
    if (!uniqueById.has(post.id)) {
      uniqueById.set(post.id, post);
    }
  }

  const sorted = Array.from(uniqueById.values()).sort(comparePostsDesc);
  const latestPosts = sorted.slice(0, latestLimit);
  const olderPool = sorted.slice(latestLimit);

  if (olderPool.length <= randomLimit) {
    return [...latestPosts, ...olderPool];
  }

  for (let i = 0; i < randomLimit; i += 1) {
    const remaining = olderPool.length - i;
    const rawRandom = randomFn();
    const clampedRandom = Number.isFinite(rawRandom) ? Math.min(Math.max(rawRandom, 0), 1) : 0;
    const offset = Math.min(Math.floor(clampedRandom * remaining), remaining - 1);
    const swapIndex = i + offset;
    const current = olderPool[i];
    const target = olderPool[swapIndex];
    if (current !== undefined && target !== undefined) {
      olderPool[i] = target;
      olderPool[swapIndex] = current;
    }
  }

  return [...latestPosts, ...olderPool.slice(0, randomLimit)];
};

export const createGraphService = (
  repository: GraphRepository = createDrizzleGraphRepository(),
  options?: SelectGraphPostsOptions,
): GraphService => ({
  getGraph: async () => {
    const joinedRows = await repository.findGraphPostRows();
    if (joinedRows.length === 0) {
      return { posts: [] };
    }

    const groupedPosts = groupJoinedGraphRows(joinedRows);
    const hasSqlSelectionOrder = joinedRows.every((row) => row.selectionBucket !== undefined);
    // SQL CTE（selectionBucket 付き）は DB 側のマイクロ秒精度順序のまま最大100件を保持し、
    // JS の Date ミリ秒丸めによる再ソートでの順序逆転を防ぐ
    const selectedPosts = hasSqlSelectionOrder
      ? groupedPosts.slice(0, GRAPH_LATEST_POST_LIMIT + GRAPH_RANDOM_POST_LIMIT)
      : selectGraphPosts(groupedPosts, options);
    return graphResponseSchema.parse({ posts: selectedPosts });
  },
});

export const defaultGraphService = createGraphService();

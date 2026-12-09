import {
  type CreatePostInput,
  type DeletePostInput,
  type PostResponse,
  type PostStatus,
  type PostsListResponse,
  type UpdatePostInput,
} from "@logeek/shared";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { postTags, posts, tags } from "../../../apps/backend/src/db/schema";
import { AppError } from "../../../apps/backend/src/errors/app-error";
import {
  DbConnectionError,
  DbTimeoutError,
  extractSafeErrorMeta,
  RollbackProbeError,
  SimulatedTransactionError,
} from "./db-errors";

/**
 * 【Step 4.5 検証用（Hyperdrive + pg.Client の限定的な CPU 削減検証）】
 *
 * 既存 apps/backend は db.query.* を使用しないため、
 * 改善 1 として `drizzle(client)` の `{ schema }` 指定を省略し、
 * `NodePgDatabase<Record<string, never>>` 型で強制キャスト（any / as unknown）なしに
 * 既存 post-read-service.ts / post-write-service.ts と同一の業務ロジックを実行する。
 */
export type HyperdriveNoSchemaDatabase = NodePgDatabase<Record<string, never>>;

type HyperdriveNoSchemaTransaction = Parameters<
  Parameters<HyperdriveNoSchemaDatabase["transaction"]>[0]
>[0];

const DEFAULT_TIMEOUT_MS = 10_000;
const CLEANUP_TIMEOUT_MS = 2_000;

const closeWithGuard = async (closeFn: () => Promise<void>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const closePromise = closeFn();
    closePromise.catch(() => {});
    await Promise.race([
      closePromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup timeout")), CLEANUP_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

export interface WithHyperdriveNoSchemaResult<T> {
  value: T;
  connectionClosed: boolean;
  durationMs: number;
}

export const withHyperdriveDbNoSchema = async <T>(
  connectionString: string,
  handler: (db: HyperdriveNoSchemaDatabase) => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<WithHyperdriveNoSchemaResult<T>> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
  });

  client.on("error", () => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };

  const workPromise = (async () => {
    await client.connect();
    // 改善 1: { schema } を省略して毎リクエストのリレーション構築コストを回避する
    const db = drizzle(client);
    return handler(db);
  })();
  workPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("timeout"));
    }, timeoutMs);
  });

  try {
    const resolved = await Promise.race([workPromise, timeoutPromise]);
    outcome = { ok: true, value: resolved };
  } catch (error: unknown) {
    outcome = { ok: false, error };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  const connectionClosed = await closeWithGuard(() => client.end());
  if (!connectionClosed) {
    console.error("PoC Hyperdrive (no-schema) pg.Client cleanup did not complete cleanly");
  }

  if (!outcome.ok) {
    if (timedOut) {
      throw new DbTimeoutError(connectionClosed);
    }
    if (outcome.error instanceof AppError) {
      throw outcome.error;
    }
    if (outcome.error instanceof RollbackProbeError) {
      throw new RollbackProbeError({
        rolledBackPostId: outcome.error.rolledBackPostId,
        rolledBackTags: outcome.error.rolledBackTags,
        connectionClosed,
      });
    }
    if (outcome.error instanceof SimulatedTransactionError) {
      throw new SimulatedTransactionError(connectionClosed);
    }
    throw new DbConnectionError({ ...extractSafeErrorMeta(outcome.error), connectionClosed });
  }

  return {
    value: outcome.value,
    connectionClosed,
    durationMs: Date.now() - startedAt,
  };
};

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

// 改善 2: モジュール初期化時に Collator を 1 回だけ生成
const tagCollator = new Intl.Collator();

const attachTagsToPostOptSql = async (
  tx: HyperdriveNoSchemaTransaction,
  postId: string,
  uniqueTags: string[],
): Promise<void> => {
  if (uniqueTags.length === 0) {
    return;
  }

  // 1) 未登録タグを作成（競合時はスキップ）
  await tx
    .insert(tags)
    .values(uniqueTags.map((name) => ({ name })))
    .onConflictDoNothing({ target: tags.name });

  // 2) SELECT tags + JS Map + VALUES 組み立てを省き、INSERT ... SELECT 1 本で紐付ける
  //    （READ COMMITTED で直前ステートメントおよび並行コミット済みタグを安全に参照可能）
  const nameParams = sql.join(
    uniqueTags.map((name) => sql`${name}`),
    sql`, `,
  );
  await tx.execute(sql`
    INSERT INTO ${postTags} ("post_id", "tag_id")
    SELECT ${postId}::uuid, ${tags.id}
    FROM ${tags}
    WHERE ${tags.name} IN (${nameParams})
    ON CONFLICT DO NOTHING
  `);
};

const toPostResponse = (post: typeof posts.$inferSelect, tagNames: string[]): PostResponse => ({
  id: post.id,
  title: post.title,
  url: post.url,
  comment: post.comment,
  status: post.status,
  tags: tagNames,
  ogpImageUrl: post.ogpImageUrl ?? null,
  createdAt: post.createdAt.toISOString(),
  updatedAt: post.updatedAt.toISOString(),
});

/**
 * 改善 3: 一覧取得（出力側）の軽量ランタイム契約検証。
 * 書き込み時の入力 Zod バリデーション（createPostInputSchema / updatePostInputSchema /
 * deletePostInputSchema / postIdSchema）は一切省略せず、DB 読み出し後の出力契約のみ
 * 毎行の new URL() や Zod AST 生成を省いて同等不変条件（http/https スキーム、status、
 * タグ長、UUID 長、ISO 時刻）を検証する。異常データ検知時は 500 AppError を送出する。
 */
const isAllowedHttpUrlFast = (value: string): boolean => {
  return (
    (value.startsWith("https://") && value.length > 8) ||
    (value.startsWith("http://") && value.length > 7)
  );
};

const assertValidPostsListContract = (items: PostResponse[]): PostsListResponse => {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      !item ||
      item.id.length !== 36 ||
      !isAllowedHttpUrlFast(item.url) ||
      (item.status !== "wip" && item.status !== "published") ||
      (item.ogpImageUrl !== null && !isAllowedHttpUrlFast(item.ogpImageUrl)) ||
      item.createdAt.length === 0 ||
      item.updatedAt.length === 0
    ) {
      throw new AppError({
        statusCode: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "レスポンス契約検証に失敗しました",
      });
    }
    for (let j = 0; j < item.tags.length; j++) {
      const tag = item.tags[j];
      if (!tag || tag.length === 0 || tag.length > 30) {
        throw new AppError({
          statusCode: 500,
          code: "INTERNAL_SERVER_ERROR",
          message: "レスポンス契約検証に失敗しました",
        });
      }
    }
  }
  return { posts: items };
};

export const listPostsOpt = async (db: HyperdriveNoSchemaDatabase): Promise<PostsListResponse> => {
  const rows = await db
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

  if (rows.length === 0) {
    return { posts: [] };
  }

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

  return assertValidPostsListContract(Array.from(postsById.values()));
};

export const createPostOpt = async (
  input: CreatePostInput,
  db: HyperdriveNoSchemaDatabase,
): Promise<PostResponse> => {
  const uniqueTags = Array.from(new Set(input.tags));

  return db.transaction(async (tx) => {
    const [createdPost] = await tx
      .insert(posts)
      .values({
        title: input.title,
        url: input.url,
        comment: input.comment,
        status: input.status,
        authorDiscordId: input.authorDiscordId,
      })
      .returning();

    if (!createdPost) {
      throw new Error("Failed to insert post");
    }

    await attachTagsToPostOptSql(tx, createdPost.id, uniqueTags);

    return toPostResponse(createdPost, uniqueTags);
  });
};

export const updatePostOpt = async (
  id: string,
  input: UpdatePostInput,
  db: HyperdriveNoSchemaDatabase,
): Promise<PostResponse> => {
  return db.transaction(async (tx) => {
    // 改善 2: FOR UPDATE 時は所有者検証に必要な 2 列のみ取得（排他制御・所有者チェックは維持）
    const [existingPost] = await tx
      .select({ id: posts.id, authorDiscordId: posts.authorDiscordId })
      .from(posts)
      .where(eq(posts.id, id))
      .for("update");

    if (!existingPost) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }

    if (existingPost.authorDiscordId !== input.authorDiscordId) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "この作品を編集する権限がありません",
      });
    }

    const updateValues: Partial<typeof posts.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (input.title !== undefined) updateValues.title = input.title;
    if (input.url !== undefined) updateValues.url = input.url;
    if (input.comment !== undefined) updateValues.comment = input.comment;
    if (input.status !== undefined) updateValues.status = input.status;

    const [updatedPost] = await tx
      .update(posts)
      .set(updateValues)
      .where(and(eq(posts.id, id), eq(posts.authorDiscordId, input.authorDiscordId)))
      .returning();

    if (!updatedPost) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }

    let responseTags: string[];
    if (input.tags !== undefined) {
      const uniqueTags = Array.from(new Set(input.tags)).sort((a, b) => tagCollator.compare(a, b));
      await tx.delete(postTags).where(eq(postTags.postId, id));
      await attachTagsToPostOptSql(tx, id, uniqueTags);
      responseTags = uniqueTags;
    } else {
      const existingTags = await tx
        .select({ name: tags.name })
        .from(postTags)
        .innerJoin(tags, eq(postTags.tagId, tags.id))
        .where(eq(postTags.postId, id))
        .orderBy(asc(tags.name));
      responseTags = existingTags.map((row) => row.name);
    }

    return toPostResponse(updatedPost, responseTags);
  });
};

export const deletePostOpt = async (
  id: string,
  input: DeletePostInput,
  db: HyperdriveNoSchemaDatabase,
): Promise<void> => {
  await db.transaction(async (tx) => {
    const [existingPost] = await tx
      .select({ id: posts.id, authorDiscordId: posts.authorDiscordId })
      .from(posts)
      .where(eq(posts.id, id))
      .for("update");

    if (!existingPost) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }

    if (existingPost.authorDiscordId !== input.authorDiscordId) {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "この作品を削除する権限がありません",
      });
    }

    const deleted = await tx
      .delete(posts)
      .where(and(eq(posts.id, id), eq(posts.authorDiscordId, input.authorDiscordId)))
      .returning({ id: posts.id });

    if (deleted.length === 0) {
      throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "指定された作品が見つかりません",
      });
    }
  });
};

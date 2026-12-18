import {
  buildGitHubProfileUrl,
  buildXProfileUrl,
  postResponseSchema,
  type CreatePostInput,
  type DeletePostInput,
  type PostResponse,
  type PublicPostAuthor,
  type UpdatePostInput,
} from "@logeek/shared";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { getDb, type Database, type DbRunner } from "../db/client";
import {
  authors,
  postIdempotencyKeys,
  postTags,
  posts,
  tags,
  type PostTagSource,
} from "../db/schema";
import { AppError } from "../errors/app-error";
import { lockChallenge, completeChallenge } from "./gacha";
import {
  computeCreatePostRequestHash,
  computeLegacyCreatePostRequestHash,
  IDEMPOTENCY_KEY_TTL_MS,
  validateIdempotencyKey,
} from "../utils/idempotency";
import {
  extractMetadataFromUrl,
  MAX_AUTO_EXTRACTED_TAGS,
  MAX_POST_TAGS,
  mergePostTags,
  parseGitHubPagesUrl,
  parseGitHubRepositoryUrl,
  type ExtractedMetadata,
  type ExtractMetadataFn,
} from "./metadata-extractor";

export interface CreatePostResult {
  post: PostResponse;
  replayed: boolean;
}

export interface CreatePostOptions {
  idempotencyKey?: string;
  now?: () => Date;
  extractMetadata?: ExtractMetadataFn;
  githubToken?: string;
}

export interface UpdatePostOptions {
  extractMetadata?: ExtractMetadataFn;
  githubToken?: string;
}

export interface CommittedPostCreationPhase1 {
  result: CreatePostResult;
  tagVersion: number;
  authorGithubUsername: string | null;
  publicAuthor?: PublicPostAuthor;
  authorLookupFailed?: boolean;
  canRefreshAuthor?: boolean;
}

export interface CommittedPostUpdatePhase1 {
  post: PostResponse;
  tagVersion: number;
  urlChanged: boolean;
  authorGithubUsername: string | null;
  publicAuthor?: PublicPostAuthor;
  authorLookupFailed?: boolean;
  canRefreshAuthor?: boolean;
}

export interface ApplyExtractedMetadataOptions {
  preferredTagOrder?: readonly string[];
  expectedUrl?: string;
  expectedTagVersion?: number;
  expectedAuthorGitHub?: { discordUserId: string; username: string };
  allowClearAutoTags?: boolean;
  allowClearOgp?: boolean;
}

export interface EnrichPostMetadataOptions {
  extractMetadata?: ExtractMetadataFn;
  expectedTagVersion?: number;
  allowClearAutoTags?: boolean;
  allowClearOgp?: boolean;
  authorDiscordId?: string;
  authorGithubUsername?: string | null;
  publicAuthor?: PublicPostAuthor;
  authorLookupFailed?: boolean;
  canRefreshAuthor?: boolean;
  githubToken?: string;
}

export type CreatePostFn = (input: CreatePostInput) => Promise<PostResponse>;
export type CreatePostWithIdempotencyFn = (
  input: CreatePostInput,
  options?: CreatePostOptions,
) => Promise<CreatePostResult>;
export type UpdatePostFn = (id: string, input: UpdatePostInput) => Promise<PostResponse>;
export type DeletePostFn = (id: string, input: DeletePostInput) => Promise<void>;

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const lockPostUrl = async (
  tx: Transaction,
  authorDiscordId: string,
  url: string,
): Promise<void> => {
  const lockKey = JSON.stringify(["logeek:post-author-url", authorDiscordId, url]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`);
};

const findPostsAtUrl = (
  tx: Transaction,
  authorDiscordId: string,
  url: string,
  exceptPostId?: string,
) =>
  // Keep this SELECT separate from acquisition: after waiting, READ COMMITTED sees the winner.
  tx
    .select({ id: posts.id })
    .from(posts)
    .where(
      and(
        eq(posts.authorDiscordId, authorDiscordId),
        eq(posts.url, url),
        exceptPostId === undefined ? undefined : ne(posts.id, exceptPostId),
      ),
    )
    .limit(2);

const deletedIdempotentPost = (): AppError =>
  new AppError({
    statusCode: 409,
    code: "CONFLICT",
    message: "この冪等性キーに対応する作品はすでに削除されています",
  });

const duplicatePostUrl = (): AppError =>
  new AppError({
    statusCode: 409,
    code: "DUPLICATE_POST_URL",
    message: "同じURLの作品をすでに登録しています。既存の作品を編集してください。",
  });

const attachTagsToPost = async (
  tx: Transaction,
  postId: string,
  uniqueTags: string[],
  source: PostTagSource = "manual",
): Promise<void> => {
  if (uniqueTags.length === 0) {
    return;
  }

  // 1) 未登録タグを一括作成（競合時はスキップ・タグ件数によらず単一配列パラメータで SQL を固定化）
  await tx.execute(
    sql`insert into ${tags} ("name") select tag_name from unnest(${sql.param(uniqueTags)}::text[]) as t(tag_name) on conflict ("name") do nothing`,
  );

  // 2) タグ ID 解決と中間テーブル登録を単一のパラメータ化 INSERT ... SELECT へ統合する
  //    READ COMMITTED 下で直前ステートメントおよび並行コミット済みタグを参照し、
  //    rowCount で対象タグがすべて紐付いたことを検証する
  //    manual 時は DB デフォルト（'manual'）を使用し、auto 時のみ明示指定する
  const linkedResult =
    source === "manual"
      ? await tx.execute(
          sql`insert into ${postTags} ("post_id", "tag_id") select ${postId}::uuid, ${tags.id} from ${tags} where ${tags.name} = any(${sql.param(uniqueTags)}::text[]) on conflict do nothing`,
        )
      : await tx.execute(
          sql`insert into ${postTags} ("post_id", "tag_id", "source") select ${postId}::uuid, ${tags.id}, ${source} from ${tags} where ${tags.name} = any(${sql.param(uniqueTags)}::text[]) on conflict do nothing`,
        );

  const linkedCount =
    typeof linkedResult.rowCount === "number"
      ? linkedResult.rowCount
      : Array.isArray(linkedResult.rows)
        ? linkedResult.rows.length
        : 0;

  if (linkedCount !== uniqueTags.length) {
    throw new Error("Failed to resolve inserted tag");
  }
};

const toPostResponse = (
  post: typeof posts.$inferSelect,
  tagNames: string[],
  author?: PublicPostAuthor | null,
): PostResponse => ({
  id: post.id,
  ...(post.prompt ? { prompt: post.prompt } : {}),
  ...(post.team ? { team: post.team } : {}),
  title: post.title,
  url: post.url,
  comment: post.comment,
  status: post.status,
  tags: tagNames,
  ogpImageUrl: post.ogpImageUrl ?? null,
  ...(author !== undefined ? { author } : {}),
  createdAt: post.createdAt.toISOString(),
  updatedAt: post.updatedAt.toISOString(),
});

const resolveMonotonicUpdatedAt = (previousUpdatedAt: Date): Date => {
  const now = new Date();
  return now.getTime() <= previousUpdatedAt.getTime()
    ? new Date(previousUpdatedAt.getTime() + 1)
    : now;
};

const haveSameTagSet = (actual: readonly string[], expected: readonly string[]): boolean => {
  if (actual.length !== expected.length) {
    return false;
  }
  const actualSorted = [...actual].sort((a, b) => a.localeCompare(b));
  const expectedSorted = [...expected].sort((a, b) => a.localeCompare(b));
  return actualSorted.every((name, idx) => name === expectedSorted[idx]);
};

const orderExistingTags = (
  dbTagNames: readonly string[],
  preferredOrder?: readonly string[],
): string[] => {
  if (!preferredOrder || preferredOrder.length === 0) {
    return [...dbTagNames];
  }

  const remaining = new Set(dbTagNames);
  const ordered: string[] = [];
  for (const name of preferredOrder) {
    if (remaining.has(name)) {
      ordered.push(name);
      remaining.delete(name);
    }
  }
  for (const name of dbTagNames) {
    if (remaining.has(name)) {
      ordered.push(name);
      remaining.delete(name);
    }
  }
  return ordered;
};

const shouldLookupAuthorGithubUsername = (url: string): boolean =>
  parseGitHubRepositoryUrl(url) === null && parseGitHubPagesUrl(url) === null;

interface ResolvedAuthorMetadata {
  githubUsername: string | null;
  publicAuthor?: PublicPostAuthor;
  hasProfileData?: boolean;
  failed?: boolean;
}

const buildPublicPostAuthorFromRow = (row?: {
  displayName?: string | null;
  githubUsername?: string | null;
  xUsername?: string | null;
}): PublicPostAuthor | undefined => {
  if (typeof row?.displayName !== "string" || row.displayName.trim().length === 0) {
    return undefined;
  }
  return {
    displayName: row.displayName,
    githubUrl: buildGitHubProfileUrl(row.githubUsername ?? null),
    xUrl: buildXProfileUrl(row.xUsername ?? null),
  };
};

type AuthorQueryRunner = Pick<Database, "select">;

const findAuthorMetadata = async (
  runner: AuthorQueryRunner,
  authorDiscordId: string,
): Promise<ResolvedAuthorMetadata> => {
  try {
    // authors テーブルの参照権限未付与（42501）や未マイグレーション（42P01）でも
    // 投稿処理を失敗させないよう best-effort で取得する
    const [authorRow] = await runner
      .select({
        displayName: authors.displayName,
        githubUsername: authors.githubUsername,
        xUsername: authors.xUsername,
      })
      .from(authors)
      .where(eq(authors.discordUserId, authorDiscordId));
    const hasProfileData = !authorRow || "displayName" in authorRow;
    return {
      githubUsername: authorRow?.githubUsername ?? null,
      publicAuthor: buildPublicPostAuthorFromRow(authorRow),
      hasProfileData,
    };
  } catch (error: unknown) {
    console.warn("Failed to resolve author profile metadata", {
      name: error instanceof Error ? error.name : "UnknownError",
    });
    return { githubUsername: null, failed: true };
  }
};

const hasDirectDbSelect = (db: Database): boolean =>
  typeof (db as Partial<Database>).select === "function";

const registerPostInTx = async (
  tx: Transaction,
  input: CreatePostInput,
  options: { lookupAuthorInTx?: boolean } = {},
): Promise<{
  post: PostResponse;
  tagVersion: number;
  authorGithubUsername: string | null;
  publicAuthor?: PublicPostAuthor;
  authorLookupFailed?: boolean;
}> => {
  if (input.challengeId !== undefined && input.status !== "published") {
    throw new AppError({
      statusCode: 400,
      code: "BAD_REQUEST",
      message: "挑戦を完了する作品は公開済み（published）で登録してください",
      details: { status: ["挑戦を完了する作品は公開済み（published）で登録してください"] },
    });
  }

  // Always acquire an author+destination URL lock before waiting on an existing post row.
  await lockPostUrl(tx, input.authorDiscordId, input.url);
  const matching = await findPostsAtUrl(tx, input.authorDiscordId, input.url);
  if (matching.length > 1 || (matching.length === 1 && !input.challengeId)) {
    throw duplicatePostUrl();
  }

  let registeredPost: typeof posts.$inferSelect;
  let responseTags: string[];
  let completedExistingPost = false;
  // A concurrent move/delete can make the original match disappear while we wait for the row.
  // Recheck all match fields under the row lock; concurrent inserts/edits TO this URL are blocked.
  const [existing] = matching[0]
    ? await tx
        .select()
        .from(posts)
        .where(
          and(
            eq(posts.id, matching[0].id),
            eq(posts.authorDiscordId, input.authorDiscordId),
            eq(posts.url, input.url),
          ),
        )
        .for("update")
    : [];
  if (existing && input.challengeId) {
    if (input.team) {
      throw new AppError({
        statusCode: 409,
        code: "DUPLICATE_POST_URL",
        message:
          "同じURLの作品があります。チーム名・メンバーは既存の作品詳細から編集し、お題への紐付けはチーム情報を入力せずに登録し直してください。",
      });
    }
    if (existing.prompt) throw duplicatePostUrl();
    if (existing.status !== "published") {
      throw new AppError({
        statusCode: 409,
        code: "CHALLENGE_POST_NOT_PUBLISHED",
        message:
          "この作品は開発中です。/edit で公開してから、/register から挑戦中のお題に紐付けて登録し直してください。",
      });
    }
    const prompt = await lockChallenge(tx, input.authorDiscordId, input.challengeId);
    const [attached] = await tx
      .update(posts)
      .set({ prompt, updatedAt: resolveMonotonicUpdatedAt(existing.updatedAt) })
      .where(eq(posts.id, existing.id))
      .returning();
    if (!attached) throw new Error("Failed to attach challenge to existing post");
    await completeChallenge(tx, input.authorDiscordId, attached.id);
    const existingTags = await tx
      .select({ name: tags.name })
      .from(postTags)
      .innerJoin(tags, eq(postTags.tagId, tags.id))
      .where(eq(postTags.postId, attached.id))
      .orderBy(asc(tags.name));
    registeredPost = attached;
    responseTags = existingTags.map(({ name }) => name);
    completedExistingPost = true;
  } else {
    // Match manual-tag limits and case-insensitive deduplication with automatic tag merging.
    responseTags = mergePostTags(input.tags, [], MAX_POST_TAGS);
    const prompt = input.challengeId
      ? await lockChallenge(tx, input.authorDiscordId, input.challengeId)
      : undefined;
    const [created] = await tx
      .insert(posts)
      .values({
        title: input.title,
        prompt,
        ...(input.team ? { team: input.team } : {}),
        url: input.url,
        comment: input.comment,
        status: input.status,
        ogpImageUrl: null,
        authorDiscordId: input.authorDiscordId,
      })
      .returning();
    if (!created) throw new Error("Failed to insert post");
    await attachTagsToPost(tx, created.id, responseTags, "manual");
    if (prompt) await completeChallenge(tx, input.authorDiscordId, created.id);
    registeredPost = created;
  }
  const authorMeta: ResolvedAuthorMetadata = options.lookupAuthorInTx
    ? await findAuthorMetadata(tx, input.authorDiscordId)
    : { githubUsername: null };

  return {
    post: postResponseSchema.parse({
      ...toPostResponse(registeredPost, responseTags, authorMeta.publicAuthor),
      ...(completedExistingPost ? { completedExistingPost: true } : {}),
    }),
    tagVersion: registeredPost.tagVersion ?? 1,
    authorGithubUsername: shouldLookupAuthorGithubUsername(input.url)
      ? authorMeta.githubUsername
      : null,
    publicAuthor: authorMeta.publicAuthor,
    authorLookupFailed: authorMeta.failed,
  };
};

/**
 * 作品本体・手動タグ・冪等性キーを単一トランザクションで先に確定させ、確定時 tagVersion も返す（Phase 1）。
 * 外部 URL 解析や Hyperdrive 接続の長期間占有を防ぐため、外部通信はこの処理の完了後に分離して行う。
 */
export const commitPostCreationPhase1 = async (
  input: CreatePostInput,
  db: Database = getDb(),
  options: Pick<CreatePostOptions, "idempotencyKey" | "now"> = {},
): Promise<CommittedPostCreationPhase1> => {
  const canQueryOutsideTx = hasDirectDbSelect(db);
  if (options.idempotencyKey === undefined) {
    const committed = await db.transaction(
      (tx) => registerPostInTx(tx, input, { lookupAuthorInTx: !canQueryOutsideTx }),
      { isolationLevel: "read committed" },
    );
    const authorMeta: ResolvedAuthorMetadata = canQueryOutsideTx
      ? await findAuthorMetadata(db, input.authorDiscordId)
      : {
          githubUsername: committed.authorGithubUsername,
          publicAuthor: committed.publicAuthor,
          failed: committed.authorLookupFailed,
        };
    const postWithAuthor =
      authorMeta.publicAuthor !== undefined
        ? postResponseSchema.parse({ ...committed.post, author: authorMeta.publicAuthor })
        : committed.post;
    return {
      result: { post: postWithAuthor, replayed: false },
      tagVersion: committed.tagVersion,
      authorGithubUsername: shouldLookupAuthorGithubUsername(committed.post.url)
        ? authorMeta.githubUsername
        : null,
      publicAuthor: authorMeta.publicAuthor,
      authorLookupFailed: authorMeta.failed,
      canRefreshAuthor: canQueryOutsideTx,
    };
  }

  const key = validateIdempotencyKey(options.idempotencyKey);
  // requestHash は自動抽出タグの影響を受けないよう元の入力から算出する
  const requestHash = computeCreatePostRequestHash(input);
  const now = options.now ? options.now() : new Date();
  const expiresAt = new Date(now.getTime() + IDEMPOTENCY_KEY_TTL_MS);

  const phase1Result = await db.transaction(
    async (tx): Promise<CommittedPostCreationPhase1> => {
      const reserved = await tx
        .insert(postIdempotencyKeys)
        .values({
          key,
          requestHash,
          postId: null,
          responsePayload: null,
          expiresAt,
        })
        .onConflictDoNothing({ target: postIdempotencyKeys.key })
        .returning({ key: postIdempotencyKeys.key });

      if (reserved.length === 0) {
        // READ COMMITTED 下で先行トランザクションの確定済み行を取得する
        const [existing] = await tx
          .select({
            key: postIdempotencyKeys.key,
            requestHash: postIdempotencyKeys.requestHash,
            postId: postIdempotencyKeys.postId,
            responsePayload: postIdempotencyKeys.responsePayload,
          })
          .from(postIdempotencyKeys)
          .where(eq(postIdempotencyKeys.key, key));

        if (!existing) {
          // ON CONFLICT 後に既存行を取得できない異常時は安全に失敗させ、暗黙の新規登録を行わない
          throw new Error("Failed to load existing idempotency key record");
        }

        const legacyRequestHash =
          input.challengeId === undefined && input.team === undefined
            ? computeLegacyCreatePostRequestHash(input)
            : null;
        if (existing.requestHash !== requestHash && existing.requestHash !== legacyRequestHash) {
          throw new AppError({
            statusCode: 409,
            code: "CONFLICT",
            message: "同一の冪等性キーで異なる内容のリクエストが送信されました",
          });
        }

        const parsedResponse = postResponseSchema.safeParse(existing.responsePayload);
        if (!parsedResponse.success) {
          throw new Error("Stored idempotency response payload is invalid");
        }

        const payload = parsedResponse.data;
        if (payload.completedExistingPost && existing.postId === null) {
          // The initial registration may already own the unique postId FK. A completion-only
          // key keeps its typed snapshot instead; retain the deleted-post check on replay.
          const [present] = await tx
            .select({ id: posts.id })
            .from(posts)
            .where(and(eq(posts.id, payload.id), eq(posts.authorDiscordId, input.authorDiscordId)));
          if (!present) throw deletedIdempotentPost();
        } else if (existing.postId === null) {
          throw deletedIdempotentPost();
        } else if (payload.id !== existing.postId) {
          throw new Error("Stored idempotency response payload does not match post_id");
        }

        return {
          result: { post: parsedResponse.data, replayed: true },
          tagVersion: 1,
          authorGithubUsername: null,
        };
      }

      if (reserved.length !== 1) {
        throw new Error("Unexpected idempotency key reservation count");
      }

      const { post, tagVersion, authorGithubUsername, publicAuthor, authorLookupFailed } =
        await registerPostInTx(tx, input, { lookupAuthorInTx: !canQueryOutsideTx });

      // CHECK 制約（post_idempotency_keys_post_id_payload_check）と整合させるため、
      // post_id と Zod 検証済み response_payload を同一 UPDATE で設定する
      const finalized = await tx
        .update(postIdempotencyKeys)
        .set({
          postId: post.completedExistingPost ? null : post.id,
          responsePayload: post,
        })
        .where(eq(postIdempotencyKeys.key, key))
        .returning({ key: postIdempotencyKeys.key });

      if (finalized.length !== 1) {
        throw new Error("Failed to finalize idempotency key record");
      }

      return {
        result: { post, replayed: false },
        tagVersion,
        authorGithubUsername,
        publicAuthor,
        authorLookupFailed,
      };
    },
    { isolationLevel: "read committed" },
  );

  if (!phase1Result.result.replayed && canQueryOutsideTx) {
    const authorMeta = await findAuthorMetadata(db, input.authorDiscordId);
    return {
      ...phase1Result,
      authorGithubUsername: shouldLookupAuthorGithubUsername(phase1Result.result.post.url)
        ? authorMeta.githubUsername
        : null,
      publicAuthor: authorMeta.publicAuthor,
      authorLookupFailed: authorMeta.failed,
      canRefreshAuthor: true,
    };
  }
  return phase1Result;
};

export const commitPostCreation = async (
  input: CreatePostInput,
  db: Database = getDb(),
  options: Pick<CreatePostOptions, "idempotencyKey" | "now"> = {},
): Promise<CreatePostResult> => {
  const { result } = await commitPostCreationPhase1(input, db, options);
  return result;
};

/**
 * 作品更新（404 / 403 所有者検証・本文更新・URL 変更時の旧自動タグ除去・tagVersion 更新）を
 * トランザクションで確定させる（Phase 1）。
 */
export const commitPostUpdatePhase1 = async (
  rawId: string,
  input: UpdatePostInput,
  db: Database = getDb(),
): Promise<CommittedPostUpdatePhase1> => {
  const id = rawId.toLowerCase();
  const canQueryOutsideTx = hasDirectDbSelect(db);
  const updateInTransaction = async (tx: Transaction) => {
    // Keep acquisition order consistent with same-URL challenge completion, including edits
    // that submit the current URL. Ownership is checked against the locked row below.
    const targetUrl = input.url;
    if (targetUrl !== undefined) await lockPostUrl(tx, input.authorDiscordId, targetUrl);
    // 同一作品への同時 PATCH / DELETE を直列化し、所有者確認後の競合を防ぐ
    // ロック取得時は所有者確認・URL 変更判定・tagVersion・単調増加 updatedAt に必要な 4 列のみ取得する
    const [existingPost] = await tx
      .select({
        authorDiscordId: posts.authorDiscordId,
        url: posts.url,
        tagVersion: posts.tagVersion,
        updatedAt: posts.updatedAt,
      })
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

    const urlChanged = targetUrl !== undefined && targetUrl !== existingPost.url;
    if (urlChanged && (await findPostsAtUrl(tx, input.authorDiscordId, targetUrl, id)).length) {
      throw duplicatePostUrl();
    }
    const tagsEdited = input.tags !== undefined;
    const currentTagVersion = existingPost.tagVersion ?? 1;
    // URL を指定した再取得開始時にも version を進め、並行処理中の古い OGP / タグ結果での上書きを防ぐ
    const nextTagVersion =
      tagsEdited || input.url !== undefined ? currentTagVersion + 1 : currentTagVersion;

    const updateValues: Partial<typeof posts.$inferInsert> = {
      updatedAt: resolveMonotonicUpdatedAt(existingPost.updatedAt),
    };
    if (nextTagVersion !== currentTagVersion) {
      updateValues.tagVersion = nextTagVersion;
    }
    if (input.title !== undefined) {
      updateValues.title = input.title;
    }
    if (input.url !== undefined) {
      updateValues.url = input.url;
      if (urlChanged) {
        updateValues.ogpImageUrl = null;
      }
    }
    if (input.team !== undefined) {
      updateValues.team = input.team;
    }
    if (input.comment !== undefined) {
      updateValues.comment = input.comment;
    }
    if (input.status !== undefined) {
      updateValues.status = input.status;
    }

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
      const uniqueManualTags = mergePostTags(input.tags, [], MAX_POST_TAGS).sort((a, b) =>
        a.localeCompare(b),
      );
      await tx.delete(postTags).where(eq(postTags.postId, id));
      await attachTagsToPost(tx, id, uniqueManualTags, "manual");
      responseTags = uniqueManualTags;
    } else {
      if (urlChanged) {
        // URL 変更時は手動タグを残し、旧 URL 由来の自動抽出タグ（source='auto'）のみ先に削除する
        await tx.delete(postTags).where(and(eq(postTags.postId, id), eq(postTags.source, "auto")));
      }
      const existingTags = await tx
        .select({ name: tags.name })
        .from(postTags)
        .innerJoin(tags, eq(postTags.tagId, tags.id))
        .where(eq(postTags.postId, id))
        .orderBy(asc(tags.name));
      responseTags = existingTags.map((row) => row.name);
    }

    const authorMeta: ResolvedAuthorMetadata = !canQueryOutsideTx
      ? await findAuthorMetadata(tx, input.authorDiscordId)
      : { githubUsername: null };

    return {
      post: postResponseSchema.parse(
        toPostResponse(updatedPost, responseTags, authorMeta.publicAuthor),
      ),
      tagVersion: updatedPost.tagVersion ?? nextTagVersion,
      urlChanged,
      authorGithubUsername:
        input.url !== undefined && shouldLookupAuthorGithubUsername(input.url)
          ? authorMeta.githubUsername
          : null,
      publicAuthor: authorMeta.publicAuthor,
      authorLookupFailed: authorMeta.failed,
      canRefreshAuthor: canQueryOutsideTx,
    };
  };
  const phase1Result = await db.transaction(updateInTransaction, {
    isolationLevel: "read committed",
  });

  if (canQueryOutsideTx) {
    const authorMeta = await findAuthorMetadata(db, input.authorDiscordId);
    const postWithAuthor =
      authorMeta.publicAuthor !== undefined
        ? postResponseSchema.parse({ ...phase1Result.post, author: authorMeta.publicAuthor })
        : phase1Result.post;
    return {
      ...phase1Result,
      post: postWithAuthor,
      authorGithubUsername:
        input.url !== undefined && shouldLookupAuthorGithubUsername(phase1Result.post.url)
          ? authorMeta.githubUsername
          : null,
      publicAuthor: authorMeta.publicAuthor,
      authorLookupFailed: authorMeta.failed,
      canRefreshAuthor: true,
    };
  }
  return phase1Result;
};

export const commitPostUpdate = async (
  id: string,
  input: UpdatePostInput,
  db: Database = getDb(),
): Promise<PostResponse> => {
  const { post } = await commitPostUpdatePhase1(id, input, db);
  return post;
};

/**
 * 確定済み作品へ外部抽出済みメタデータ（auto タグ等）を後から反映する（Phase 3）。
 *
 * - 反映前に作品が削除されていた場合、または抽出中に URL 変更・手動タグ編集（tagVersion 変化）が
 *   確定していた場合は null を返し、同一タグ集合の再設定や source 変更を含め後続編集を優先する。
 * - URL・tagVersion が同一でタイトルやコメント等のみ編集された場合は、その編集内容を保ったまま自動タグを統合する。
 * - #47 の冪等性レスポンス同一性を維持するため、post_idempotency_keys.responsePayload は更新しない。
 */
export const applyExtractedMetadataToPost = async (
  postId: string,
  extracted: ExtractedMetadata,
  db: Database = getDb(),
  options: ApplyExtractedMetadataOptions = {},
): Promise<PostResponse | null> => {
  const mayClearAutoTags =
    options.allowClearAutoTags === true && !extracted.preserveExistingAutoTags;
  const mayClearOgp = options.allowClearOgp === true && !extracted.preserveExistingOgp;
  if (
    extracted.tags.length === 0 &&
    extracted.ogpImageUrl === null &&
    !mayClearAutoTags &&
    !mayClearOgp
  ) {
    return null;
  }

  return db.transaction(async (tx) => {
    const [targetPost] = await tx.select().from(posts).where(eq(posts.id, postId)).for("update");
    if (!targetPost) {
      return null;
    }

    if (options.expectedUrl !== undefined && targetPost.url !== options.expectedUrl) {
      return null;
    }

    const currentTagVersion = targetPost.tagVersion ?? 1;
    if (
      options.expectedTagVersion !== undefined &&
      currentTagVersion !== options.expectedTagVersion
    ) {
      return null;
    }

    let publicAuthor: PublicPostAuthor | undefined;
    if (options.expectedAuthorGitHub) {
      const { discordUserId, username } = options.expectedAuthorGitHub;
      if (targetPost.authorDiscordId !== discordUserId) return null;
      // 結果を書き込む時点でも同じ GitHub が設定されている必要がある。
      // トランザクション内の行ロックで確認と反映の合間のプロフィール変更を防ぐ。
      const [author] = await tx
        .select({
          displayName: authors.displayName,
          githubUsername: authors.githubUsername,
          xUsername: authors.xUsername,
        })
        .from(authors)
        .where(eq(authors.discordUserId, discordUserId))
        .for("share");
      if (author?.githubUsername?.toLowerCase() !== username.toLowerCase()) return null;
      publicAuthor = buildPublicPostAuthorFromRow(author);
    }

    const existingTagRows = await tx
      .select({ name: tags.name, source: postTags.source })
      .from(postTags)
      .innerJoin(tags, eq(postTags.tagId, tags.id))
      .where(eq(postTags.postId, postId))
      .orderBy(asc(tags.name));

    const existingManualNames = orderExistingTags(
      existingTagRows.filter((row) => row.source !== "auto").map((row) => row.name),
      options.preferredTagOrder,
    );
    const existingAutoNames = existingTagRows
      .filter((row) => row.source === "auto")
      .map((row) => row.name);

    const remainingDbSlotCount = Math.max(0, MAX_POST_TAGS - existingManualNames.length);
    const autoSlotLimit = Math.min(remainingDbSlotCount, MAX_AUTO_EXTRACTED_TAGS);
    const mergedTags = extracted.preserveExistingAutoTags
      ? mergePostTags([...existingManualNames, ...existingAutoNames], extracted.tags, MAX_POST_TAGS)
      : mergePostTags(existingManualNames, extracted.tags, MAX_POST_TAGS);
    const existingManualLower = new Set(existingManualNames.map((name) => name.toLowerCase()));
    // 既存作品に大文字小文字違いの手動タグがある場合でも、DB 上の post_tags 行数・自動タグ上限を超えないよう制限する
    const desiredAutoTags = mergedTags
      .filter((name) => !existingManualLower.has(name.toLowerCase()))
      .slice(0, autoSlotLimit);
    const autoTagsChanged = !haveSameTagSet(existingAutoNames, desiredAutoTags);
    const responseTags = [...existingManualNames, ...desiredAutoTags];
    const canClearOgp = options.allowClearOgp === true && !extracted.preserveExistingOgp;
    const canUpdateOgp = extracted.ogpImageUrl !== null || canClearOgp;
    const ogpChanged = canUpdateOgp && extracted.ogpImageUrl !== targetPost.ogpImageUrl;

    if (!autoTagsChanged && !ogpChanged) {
      return null;
    }

    if (autoTagsChanged) {
      // 同一 GitHub URL の再取得時も含め、旧自動タグ（source='auto'）は最新抽出結果へ差し替える
      if (existingAutoNames.length > 0) {
        await tx
          .delete(postTags)
          .where(and(eq(postTags.postId, postId), eq(postTags.source, "auto")));
      }
      if (desiredAutoTags.length > 0) {
        await attachTagsToPost(tx, postId, desiredAutoTags, "auto");
      }
    }

    const postUpdates: Partial<typeof posts.$inferInsert> = {
      updatedAt: resolveMonotonicUpdatedAt(targetPost.updatedAt),
    };
    if (autoTagsChanged || ogpChanged) {
      postUpdates.tagVersion = currentTagVersion + 1;
    }
    if (ogpChanged) {
      postUpdates.ogpImageUrl = extracted.ogpImageUrl;
    }

    const [updatedPost] = await tx
      .update(posts)
      .set(postUpdates)
      .where(eq(posts.id, postId))
      .returning();

    const latestPost = updatedPost ?? { ...targetPost, ...postUpdates };
    return postResponseSchema.parse(toPostResponse(latestPost, responseTags, publicAuthor));
  });
};

/**
 * 確定済み作品に対し、DB 接続・トランザクションを閉じた状態で外部メタデータを取得し、
 * best-effort で短い再接続トランザクションへ反映する（Phase 2 + Phase 3）。
 */
export const enrichPostMetadataBestEffort = async (
  post: PostResponse,
  runWithDb: DbRunner,
  options: EnrichPostMetadataOptions = {},
): Promise<PostResponse> => {
  const fallbackAuthor = options.publicAuthor !== undefined ? options.publicAuthor : post.author;

  // 解析中に /profile で SNS 連携解除等が行われた場合も最新状態を配信するため、
  // 外部抽出後に authors を再取得して反映する
  const resolveLatestAuthorWithDb = async (
    db: Database,
  ): Promise<PublicPostAuthor | null | undefined> => {
    if (!options.authorDiscordId) {
      return fallbackAuthor;
    }
    if (options.authorLookupFailed || !hasDirectDbSelect(db)) {
      return options.authorLookupFailed ? undefined : fallbackAuthor;
    }
    try {
      const latest = await findAuthorMetadata(db, options.authorDiscordId);
      if (latest.failed) {
        // 再取得失敗時は連携解除前の古いリンクを配信しないよう作者情報を省略する
        return undefined;
      }
      if (!latest.hasProfileData) {
        return fallbackAuthor;
      }
      if (latest.publicAuthor !== undefined) {
        return latest.publicAuthor;
      }
      return fallbackAuthor !== undefined ? null : undefined;
    } catch {
      return undefined;
    }
  };

  const applyLatestAuthor = (
    target: PostResponse,
    latestAuthor: PublicPostAuthor | null | undefined,
  ): PostResponse => {
    if (latestAuthor === undefined) {
      if (target.author === undefined) {
        return target;
      }
      const { author: _omitted, ...withoutAuthor } = target;
      return withoutAuthor;
    }
    return { ...target, author: latestAuthor };
  };

  const finalizeWithoutPhase3Write = async (target: PostResponse): Promise<PostResponse> => {
    if (options.authorLookupFailed) {
      return applyLatestAuthor(target, undefined);
    }
    if (!options.authorDiscordId || options.canRefreshAuthor === false) {
      return applyLatestAuthor(target, fallbackAuthor);
    }
    try {
      const latestAuthor = await runWithDb(resolveLatestAuthorWithDb);
      return applyLatestAuthor(target, latestAuthor);
    } catch {
      return applyLatestAuthor(target, undefined);
    }
  };

  let extracted: ExtractedMetadata;
  try {
    // 正常な0件取得（空オブジェクト返却）と取得失敗（例外）を区別するため extractMetadataFromUrl を使用する
    const isDefaultExtractor = options.extractMetadata === undefined;
    const extractor = options.extractMetadata ?? extractMetadataFromUrl;
    const extractorOptions = {
      ...(options.authorGithubUsername !== undefined
        ? { authorGithubUsername: options.authorGithubUsername }
        : {}),
      ...(options.githubToken !== undefined ? { githubToken: options.githubToken } : {}),
      ...(isDefaultExtractor ? { allowPublicWebFetch: true } : {}),
    };
    const hasExtractorOptions = Object.keys(extractorOptions).length > 0;
    extracted = hasExtractorOptions
      ? await extractor(post.url, extractorOptions)
      : await extractor(post.url);
  } catch (error: unknown) {
    console.warn("Metadata extraction failed after post commit", {
      name: error instanceof Error ? error.name : "UnknownError",
    });
    // 外部抽出失敗時も、解析中に /profile で初登録・解除された作者情報を反映する
    return finalizeWithoutPhase3Write(post);
  }

  const mayClearAutoTags =
    options.allowClearAutoTags === true && !extracted.preserveExistingAutoTags;
  const mayClearOgp = options.allowClearOgp === true && !extracted.preserveExistingOgp;
  if (
    extracted.tags.length === 0 &&
    extracted.ogpImageUrl === null &&
    !mayClearAutoTags &&
    !mayClearOgp
  ) {
    // 抽出結果が0件でも、解析中に /profile で初登録・解除された作者情報を反映する
    return finalizeWithoutPhase3Write(post);
  }

  try {
    const { enriched, latestAuthor } = await runWithDb(async (db) => {
      const updated = await applyExtractedMetadataToPost(post.id, extracted, db, {
        preferredTagOrder: post.tags,
        expectedUrl: post.url,
        expectedTagVersion: options.expectedTagVersion,
        allowClearAutoTags: options.allowClearAutoTags,
        allowClearOgp: options.allowClearOgp,
      });
      const latest = await resolveLatestAuthorWithDb(db);
      return { enriched: updated, latestAuthor: latest };
    });
    return applyLatestAuthor(enriched ?? post, latestAuthor);
  } catch (error: unknown) {
    console.warn("Failed to persist extracted metadata after post commit", {
      name: error instanceof Error ? error.name : "UnknownError",
    });
    return finalizeWithoutPhase3Write(post);
  }
};

export const createPost = async (
  input: CreatePostInput,
  db: Database = getDb(),
  options: { extractMetadata?: ExtractMetadataFn; githubToken?: string } = {},
): Promise<PostResponse> => {
  const {
    result,
    tagVersion,
    authorGithubUsername,
    publicAuthor,
    authorLookupFailed,
    canRefreshAuthor,
  } = await commitPostCreationPhase1(input, db);
  if (result.post.completedExistingPost) return result.post;
  return enrichPostMetadataBestEffort(result.post, (fn) => fn(db), {
    extractMetadata: options.extractMetadata,
    expectedTagVersion: tagVersion,
    authorDiscordId: input.authorDiscordId,
    authorGithubUsername,
    publicAuthor,
    authorLookupFailed,
    canRefreshAuthor,
    githubToken: options.githubToken,
  });
};

/**
 * 冪等性キー（Idempotency-Key）付きの作品登録を単一トランザクションで原子的に実行する。
 *
 * - キー未指定時は既存の createPost と同一経路で新規登録する（Node.js Bot 後方互換）。
 * - 同一キーの競合制御は PostgreSQL の READ COMMITTED 分離レベルを前提とする：
 *   先行トランザクションが COMMIT / ROLLBACK するまで INSERT ... ON CONFLICT DO NOTHING が待機し、
 *   先行 COMMIT 後に 0 行返却となった直後の SELECT が最新スナップショットで確定済み行を参照できる。
 * - リプレイ時は外部メタデータ取得を実行せず保存済み応答をそのまま返す。
 * - キー指定時の初回登録でも #47 の応答同一性を保つため、確定済み responsePayload は上書きせず
 *   初回レスポンスも確定済み内容のまま返す（DB への自動タグ反映は best-effort で独立して行う）。
 * - 保持期限は 24 時間とするが定期パージは実装せず、手動／週次パージ（#49）後の重複排除は保証しない。
 */
export const createPostWithIdempotency = async (
  input: CreatePostInput,
  db: Database = getDb(),
  options: CreatePostOptions = {},
): Promise<CreatePostResult> => {
  const {
    result: committed,
    tagVersion,
    authorGithubUsername,
    publicAuthor,
    authorLookupFailed,
    canRefreshAuthor,
  } = await commitPostCreationPhase1(input, db, options);
  if (committed.replayed || committed.post.completedExistingPost) {
    return committed;
  }

  const enriched = await enrichPostMetadataBestEffort(committed.post, (fn) => fn(db), {
    extractMetadata: options.extractMetadata,
    expectedTagVersion: tagVersion,
    authorDiscordId: input.authorDiscordId,
    authorGithubUsername,
    publicAuthor,
    authorLookupFailed,
    canRefreshAuthor,
    githubToken: options.githubToken,
  });

  if (options.idempotencyKey !== undefined) {
    return committed;
  }

  return { post: enriched, replayed: false };
};

export const updatePost = async (
  id: string,
  input: UpdatePostInput,
  db: Database = getDb(),
  options: UpdatePostOptions = {},
): Promise<PostResponse> => {
  const {
    post: committed,
    tagVersion,
    urlChanged,
    authorGithubUsername,
    publicAuthor,
    authorLookupFailed,
    canRefreshAuthor,
  } = await commitPostUpdatePhase1(id, input, db);
  if (input.url === undefined) {
    return committed;
  }

  return enrichPostMetadataBestEffort(committed, (fn) => fn(db), {
    extractMetadata: options.extractMetadata,
    expectedTagVersion: tagVersion,
    allowClearAutoTags: !urlChanged && committed.tags.length > 0,
    allowClearOgp: !urlChanged && committed.ogpImageUrl !== null,
    authorDiscordId: input.authorDiscordId,
    authorGithubUsername,
    publicAuthor,
    authorLookupFailed,
    canRefreshAuthor,
    githubToken: options.githubToken,
  });
};

export const deletePost = async (
  rawId: string,
  input: DeletePostInput,
  db: Database = getDb(),
): Promise<void> => {
  const id = rawId.toLowerCase();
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

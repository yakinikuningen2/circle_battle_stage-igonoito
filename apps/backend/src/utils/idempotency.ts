import { createHash } from "node:crypto";
import type { CreatePostInput } from "@logeek/shared";
import { AppError } from "../errors/app-error";
import { MAX_POST_TAGS, mergePostTags } from "../services/metadata-extractor";

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
export const IDEMPOTENCY_REPLAYED_HEADER = "Idempotency-Replayed";
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const IDEMPOTENCY_KEY_TTL_MS = 24 * 60 * 60 * 1000;

// 空白・制御文字・非 ASCII 文字を拒否し、半角印字可能 ASCII (0x21-0x7E) のみを許可する
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]+$/;

export const validateIdempotencyKey = (value: string): string => {
  if (
    value.length === 0 ||
    value.length > IDEMPOTENCY_KEY_MAX_LENGTH ||
    !IDEMPOTENCY_KEY_PATTERN.test(value)
  ) {
    throw new AppError({
      statusCode: 400,
      code: "BAD_REQUEST",
      message: "Idempotency-Key ヘッダーが不正です",
      details: {
        [IDEMPOTENCY_KEY_HEADER]: [
          `Idempotency-Keyは1文字以上${IDEMPOTENCY_KEY_MAX_LENGTH}文字以内の半角印字可能文字（空白・制御文字不可）で指定してください`,
        ],
      },
    });
  }
  return value;
};

export const parseIdempotencyKeyHeader = (rawHeader: string | undefined): string | undefined => {
  if (rawHeader === undefined) {
    return undefined;
  }
  return validateIdempotencyKey(rawHeader);
};

export interface NormalizedCreatePostHashPayload {
  title: string;
  url: string;
  comment: string;
  status: CreatePostInput["status"];
  tags: string[];
  authorDiscordId: string;
  challengeId?: string;
  team?: CreatePostInput["team"];
}

/**
 * Zod 検証後の CreatePostInput を固定キー順で正規化する。
 * - デフォルト値（comment: "", status: "wip", tags: []）および trim 済みの値を前提とする
 * - 挑戦の指定があるときだけその情報を加え、既存の登録ハッシュを維持する
 * - tags は既存 createPost と同一の重複除去（先出順維持）を適用し、順序違いは別内容として扱う
 */
export const normalizeCreatePostInputForHash = (
  input: CreatePostInput,
): NormalizedCreatePostHashPayload => ({
  title: input.title,
  url: input.url,
  comment: input.comment,
  status: input.status,
  tags: mergePostTags(input.tags, [], MAX_POST_TAGS),
  authorDiscordId: input.authorDiscordId,
  ...(input.challengeId ? { challengeId: input.challengeId } : {}),
  ...(input.team ? { team: { name: input.team.name, members: input.team.members } } : {}),
});

export const computeCreatePostRequestHash = (input: CreatePostInput): string => {
  const normalized = normalizeCreatePostInputForHash(input);
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
};

/**
 * タグ重複判定を大文字・小文字非区別へ統一する前の既存（保持期間 24 時間内）キー互換用ハッシュを算出する。
 */
export const computeLegacyCreatePostRequestHash = (input: CreatePostInput): string => {
  const legacyPayload: NormalizedCreatePostHashPayload = {
    title: input.title,
    url: input.url,
    comment: input.comment,
    status: input.status,
    tags: Array.from(new Set(input.tags)),
    authorDiscordId: input.authorDiscordId,
  };
  return createHash("sha256").update(JSON.stringify(legacyPayload)).digest("hex");
};

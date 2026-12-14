import {
  postIdSchema,
  updatePostInputSchema,
  type OwnedPostResponse,
  type PostResponse,
  type PostStatus,
  type UpdatePostInput,
} from "@logeek/shared";
import {
  BUTTON_STYLE,
  DISCORD_COMPONENT_TYPE,
  TEXT_INPUT_STYLE,
  type ModalSubmittedComponent,
} from "../worker/discord-types";
import {
  extractRegisterModalFields,
  REGISTER_FIELD_IDS,
  truncateDiscordMessage,
  type RawRegisterModalFields,
} from "../worker/register-modal";

export const EDIT_COMMAND_NAME = "edit";
export const EDIT_SELECT_POST_CUSTOM_ID = "edit-post-select";
export const EDIT_BACK_TO_LIST_CUSTOM_ID = "edit-post-back";
export const EDIT_DELETE_CANCEL_CUSTOM_ID = "edit-post-delete-cancel";

const EDIT_OPEN_MODAL_PREFIX = "edit-post-open-modal:";
const EDIT_STATUS_PREFIX = "edit-post-status:";
const EDIT_DELETE_ASK_PREFIX = "edit-post-delete-ask:";
const EDIT_DELETE_CONFIRM_PREFIX = "edit-post-delete-confirm:";
const EDIT_MODAL_FULL_PREFIX = "edit-post-modal:f:";
const EDIT_MODAL_PARTIAL_PREFIX = "edit-post-modal:partial:";
const BASELINE_HEX_PATTERN = /^[0-9a-f]{40}$/;
const textEncoder = new TextEncoder();

const DISCORD_SELECT_MAX_OPTIONS = 25;
const DISCORD_SELECT_LABEL_MAX_LENGTH = 100;
const DISCORD_SELECT_DESCRIPTION_MAX_LENGTH = 100;

export const editCommandJson = {
  name: EDIT_COMMAND_NAME,
  description: "登録済みの自分の作品を編集・削除します",
  type: 1,
} as const;

export type EditModalMode = "full" | "partial";

export type ParsedEditComponentAction =
  | { kind: "select_post" }
  | { kind: "back_to_list" }
  | { kind: "cancel_delete" }
  | { kind: "open_modal"; postId: string }
  | { kind: "toggle_status"; postId: string; nextStatus: PostStatus }
  | { kind: "ask_delete"; postId: string }
  | { kind: "confirm_delete"; postId: string };

export interface EditModalBaseline {
  title: string;
  url: string;
  comment: string;
  status: string;
  tags: string;
}

export interface ParsedEditModalCustomId {
  mode: EditModalMode;
  postId: string;
  baseline?: EditModalBaseline;
}

const hashFieldValue = (value: string): string => {
  const bytes = textEncoder.encode(value);
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
};

const canonicalManualTagsKey = (tags: readonly string[]): string => {
  const unique = Array.from(new Set(tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)));
  unique.sort((a, b) => a.localeCompare(b));
  return unique.join("\u0000");
};

export const computeEditModalBaseline = (post: OwnedPostResponse): EditModalBaseline => ({
  title: hashFieldValue(post.title.trim()),
  url: hashFieldValue(post.url.trim()),
  comment: hashFieldValue(post.comment.trim()),
  status: hashFieldValue(post.status),
  tags: hashFieldValue(canonicalManualTagsKey(post.manualTags)),
});

const serializeBaseline = (baseline: EditModalBaseline): string =>
  `${baseline.title}${baseline.url}${baseline.comment}${baseline.status}${baseline.tags}`;

const deserializeBaseline = (raw: string): EditModalBaseline | null => {
  if (!BASELINE_HEX_PATTERN.test(raw)) return null;
  return {
    title: raw.slice(0, 8),
    url: raw.slice(8, 16),
    comment: raw.slice(16, 24),
    status: raw.slice(24, 32),
    tags: raw.slice(32, 40),
  };
};

const parseValidatedPostId = (rawId: string): string | null => {
  const parsed = postIdSchema.safeParse(rawId);
  return parsed.success ? parsed.data.toLowerCase() : null;
};

export const buildEditOpenModalCustomId = (postId: string): string =>
  `${EDIT_OPEN_MODAL_PREFIX}${postId}`;

export const buildEditStatusCustomId = (nextStatus: PostStatus, postId: string): string =>
  `${EDIT_STATUS_PREFIX}${nextStatus}:${postId}`;

export const buildEditDeleteAskCustomId = (postId: string): string =>
  `${EDIT_DELETE_ASK_PREFIX}${postId}`;

export const buildEditDeleteConfirmCustomId = (postId: string): string =>
  `${EDIT_DELETE_CONFIRM_PREFIX}${postId}`;

export const buildEditModalCustomId = (
  mode: EditModalMode,
  postId: string,
  baseline?: EditModalBaseline,
): string => {
  if (mode === "full" && baseline) {
    return `${EDIT_MODAL_FULL_PREFIX}${postId}:${serializeBaseline(baseline)}`;
  }
  return `${EDIT_MODAL_PARTIAL_PREFIX}${postId}`;
};

export const parseEditComponentCustomId = (customId: string): ParsedEditComponentAction | null => {
  if (customId === EDIT_SELECT_POST_CUSTOM_ID) {
    return { kind: "select_post" };
  }
  if (customId === EDIT_BACK_TO_LIST_CUSTOM_ID) {
    return { kind: "back_to_list" };
  }
  if (customId === EDIT_DELETE_CANCEL_CUSTOM_ID) {
    return { kind: "cancel_delete" };
  }
  if (customId.startsWith(EDIT_OPEN_MODAL_PREFIX)) {
    const postId = parseValidatedPostId(customId.slice(EDIT_OPEN_MODAL_PREFIX.length));
    return postId ? { kind: "open_modal", postId } : null;
  }
  if (customId.startsWith(EDIT_STATUS_PREFIX)) {
    const rest = customId.slice(EDIT_STATUS_PREFIX.length);
    const colonIndex = rest.indexOf(":");
    if (colonIndex <= 0) return null;
    const rawStatus = rest.slice(0, colonIndex);
    if (rawStatus !== "wip" && rawStatus !== "published") return null;
    const postId = parseValidatedPostId(rest.slice(colonIndex + 1));
    return postId ? { kind: "toggle_status", postId, nextStatus: rawStatus } : null;
  }
  if (customId.startsWith(EDIT_DELETE_ASK_PREFIX)) {
    const postId = parseValidatedPostId(customId.slice(EDIT_DELETE_ASK_PREFIX.length));
    return postId ? { kind: "ask_delete", postId } : null;
  }
  if (customId.startsWith(EDIT_DELETE_CONFIRM_PREFIX)) {
    const postId = parseValidatedPostId(customId.slice(EDIT_DELETE_CONFIRM_PREFIX.length));
    return postId ? { kind: "confirm_delete", postId } : null;
  }
  return null;
};

export const parseEditModalCustomId = (customId: string): ParsedEditModalCustomId | null => {
  if (customId.startsWith(EDIT_MODAL_FULL_PREFIX)) {
    const rest = customId.slice(EDIT_MODAL_FULL_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const postId = parseValidatedPostId(rest.slice(0, sep));
    const baseline = deserializeBaseline(rest.slice(sep + 1));
    return postId && baseline ? { mode: "full", postId, baseline } : null;
  }
  if (customId.startsWith(EDIT_MODAL_PARTIAL_PREFIX)) {
    const postId = parseValidatedPostId(customId.slice(EDIT_MODAL_PARTIAL_PREFIX.length));
    return postId ? { mode: "partial", postId } : null;
  }
  return null;
};

const statusLabel = (status: PostStatus): string =>
  status === "published" ? "公開済み" : "開発中";

export const buildAuthorPostSelectPayload = (
  posts: readonly PostResponse[],
  hasMore: boolean = false,
) => {
  if (posts.length === 0) {
    return {
      content:
        "編集・削除できる自分の作品はまだ登録されていません。先に `/register` で作品を登録してください。",
      components: [] as Record<string, unknown>[],
    };
  }

  const visiblePosts = posts.slice(0, DISCORD_SELECT_MAX_OPTIONS);
  const options = visiblePosts.map((post) => ({
    label: truncateDiscordMessage(
      `[${statusLabel(post.status)}] ${post.title}`,
      DISCORD_SELECT_LABEL_MAX_LENGTH,
    ),
    value: post.id,
    description: truncateDiscordMessage(post.url, DISCORD_SELECT_DESCRIPTION_MAX_LENGTH),
  }));

  const lines = ["編集または削除したい自分の作品を選択してください。"];
  if (hasMore || posts.length > DISCORD_SELECT_MAX_OPTIONS) {
    lines.push(`※ 直近 ${DISCORD_SELECT_MAX_OPTIONS} 件の作品を表示しています。`);
  }

  return {
    content: truncateDiscordMessage(lines.join("\n")),
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
            custom_id: EDIT_SELECT_POST_CUSTOM_ID,
            placeholder: "作品を選択してください",
            options,
          },
        ],
      },
    ],
  };
};

export const formatPostDetailSummary = (post: PostResponse): string => {
  const tagsLabel = post.tags.length > 0 ? post.tags.join(", ") : "なし";
  const commentLabel = post.comment.trim().length > 0 ? post.comment : "なし";
  return [
    `・タイトル: ${post.title}`,
    `・URL: ${post.url}`,
    `・ステータス: ${statusLabel(post.status)}`,
    `・タグ: ${tagsLabel}`,
    `・コメント: ${commentLabel}`,
  ].join("\n");
};

export const buildPostActionPanelPayload = (post: PostResponse, heading?: string) => {
  const nextStatus: PostStatus = post.status === "wip" ? "published" : "wip";
  const toggleLabel = nextStatus === "published" ? "公開済みに切替" : "開発中に切替";
  const toggleStyle = nextStatus === "published" ? BUTTON_STYLE.SUCCESS : BUTTON_STYLE.SECONDARY;
  const header = heading ?? "選択中の作品です。実行したい操作を選んでください。";

  return {
    content: truncateDiscordMessage(`${header}\n${formatPostDetailSummary(post)}`),
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.BUTTON,
            style: BUTTON_STYLE.PRIMARY,
            label: "内容を編集",
            custom_id: buildEditOpenModalCustomId(post.id),
          },
          {
            type: DISCORD_COMPONENT_TYPE.BUTTON,
            style: toggleStyle,
            label: toggleLabel,
            custom_id: buildEditStatusCustomId(nextStatus, post.id),
          },
          {
            type: DISCORD_COMPONENT_TYPE.BUTTON,
            style: BUTTON_STYLE.DANGER,
            label: "削除する",
            custom_id: buildEditDeleteAskCustomId(post.id),
          },
          {
            type: DISCORD_COMPONENT_TYPE.BUTTON,
            style: BUTTON_STYLE.SECONDARY,
            label: "作品一覧へ戻る",
            custom_id: EDIT_BACK_TO_LIST_CUSTOM_ID,
          },
        ],
      },
    ],
  };
};

export const buildDeleteConfirmationPayload = (post: PostResponse) => ({
  content: truncateDiscordMessage(
    [
      "以下の作品を本当に削除しますか？この操作は取り消せません。",
      formatPostDetailSummary(post),
    ].join("\n"),
  ),
  components: [
    {
      type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
      components: [
        {
          type: DISCORD_COMPONENT_TYPE.BUTTON,
          style: BUTTON_STYLE.DANGER,
          label: "削除を確定する",
          custom_id: buildEditDeleteConfirmCustomId(post.id),
        },
        {
          type: DISCORD_COMPONENT_TYPE.BUTTON,
          style: BUTTON_STYLE.SECONDARY,
          label: "キャンセル",
          custom_id: EDIT_DELETE_CANCEL_CUSTOM_ID,
        },
      ],
    },
  ],
});

/**
 * 作品編集モーダルを構築する。
 * existingPost が取得できた場合は現在値（手動タグのみ）をプリフィルし、
 * 初期値のフィンガープリントを custom_id に埋め込んで送信時に変更項目のみ PATCH する（full モード）。
 * 3 秒制限保護のため取得を打ち切った場合は変更したい項目のみ入力する partial モードへフォールバックする。
 */
export const buildEditPostModalData = (postId: string, existingPost?: OwnedPostResponse) => {
  const mode: EditModalMode = existingPost ? "full" : "partial";
  const baseline = existingPost ? computeEditModalBaseline(existingPost) : undefined;

  return {
    custom_id: buildEditModalCustomId(mode, postId, baseline),
    title: "作品を編集",
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: mode === "full" ? "タイトル" : "タイトル（変更しない場合は空欄）",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.title,
          style: TEXT_INPUT_STYLE.SHORT,
          required: mode === "full",
          max_length: 100,
          placeholder: "例: LoGeek Gallery",
          ...(existingPost ? { value: existingPost.title } : {}),
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: mode === "full" ? "作品 URL（http / https）" : "作品 URL（変更しない場合は空欄）",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.url,
          style: TEXT_INPUT_STYLE.SHORT,
          required: mode === "full",
          placeholder: "https://example.com/my-project",
          ...(existingPost ? { value: existingPost.url } : {}),
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label:
          mode === "full" ? "一言コメント（空欄でクリア）" : "一言コメント（変更しない場合は空欄）",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.comment,
          style: TEXT_INPUT_STYLE.PARAGRAPH,
          required: false,
          max_length: 500,
          placeholder: "作品のこだわりやアピールポイントなど",
          ...(existingPost ? { value: existingPost.comment } : {}),
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "公開ステータス（未選択時は現在値を維持）",
        component: {
          type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
          custom_id: REGISTER_FIELD_IDS.status,
          placeholder: "変更する場合のみ選択してください",
          required: false,
          options: [
            {
              label: "開発中",
              value: "wip",
              ...(existingPost?.status === "wip" ? { default: true } : {}),
            },
            {
              label: "公開済み",
              value: "published",
              ...(existingPost?.status === "published" ? { default: true } : {}),
            },
          ],
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label:
          mode === "full"
            ? "手動タグ（カンマ区切り・最大10個・空欄で解除）"
            : "手動タグ（カンマ区切り・変更しない場合は空欄）",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.tags,
          style: TEXT_INPUT_STYLE.SHORT,
          required: false,
          placeholder: "例: TypeScript, Hono, Next.js",
          ...(existingPost && existingPost.manualTags.length > 0
            ? { value: existingPost.manualTags.join(", ") }
            : {}),
        },
      },
    ],
  };
};

export const extractEditModalFields = (
  components: readonly ModalSubmittedComponent[],
  authorDiscordId: string,
): RawRegisterModalFields => extractRegisterModalFields(components, authorDiscordId);

export type ParseEditModalResult =
  { success: true; data: UpdatePostInput } | { success: false; errorMessage: string };

const parseTagList = (rawTags: string): string[] =>
  rawTags
    .split(/[,、]/)
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);

export const parseEditModalInput = (
  fields: RawRegisterModalFields,
  mode: EditModalMode,
  baseline?: EditModalBaseline,
): ParseEditModalResult => {
  const normalizedStatus = fields.status.trim().toLowerCase();
  const statusValue = normalizedStatus.length > 0 ? normalizedStatus : undefined;

  const candidate: Record<string, unknown> = {
    authorDiscordId: fields.authorDiscordId,
  };

  if (mode === "full" && baseline) {
    if (hashFieldValue(fields.title.trim()) !== baseline.title) {
      candidate.title = fields.title;
    }
    if (hashFieldValue(fields.url.trim()) !== baseline.url) {
      candidate.url = fields.url;
    }
    if (hashFieldValue(fields.comment.trim()) !== baseline.comment) {
      candidate.comment = fields.comment;
    }
    if (statusValue !== undefined && hashFieldValue(statusValue) !== baseline.status) {
      candidate.status = statusValue;
    }
    const parsedTags = parseTagList(fields.tags);
    if (hashFieldValue(canonicalManualTagsKey(parsedTags)) !== baseline.tags) {
      candidate.tags = parsedTags;
    }
  } else {
    if (fields.title.trim().length > 0) candidate.title = fields.title;
    if (fields.url.trim().length > 0) candidate.url = fields.url;
    if (fields.comment.trim().length > 0) candidate.comment = fields.comment;
    if (statusValue !== undefined) candidate.status = statusValue;
    const parsedTags = parseTagList(fields.tags);
    if (parsedTags.length > 0) candidate.tags = parsedTags;
  }

  const result = updatePostInputSchema.safeParse(candidate);
  if (result.success) {
    return { success: true, data: result.data };
  }

  const flattened = result.error.flatten();
  const messages: string[] = [...flattened.formErrors];
  const fieldErrors = flattened.fieldErrors;

  if (fieldErrors.title?.length) messages.push(...fieldErrors.title);
  if (fieldErrors.url?.length) messages.push(...fieldErrors.url);
  if (fieldErrors.comment?.length) messages.push(...fieldErrors.comment);
  if (fieldErrors.status?.length) {
    messages.push("公開ステータスは「開発中」または「公開済み」を選択してください。");
  }
  if (fieldErrors.tags?.length) messages.push(...fieldErrors.tags);
  if (fieldErrors.authorDiscordId?.length) messages.push(...fieldErrors.authorDiscordId);

  const uniqueMessages = Array.from(new Set(messages));
  const detailText =
    uniqueMessages.length > 0
      ? uniqueMessages.map((msg) => `・${msg}`).join("\n")
      : "・入力内容を確認してください。";

  return {
    success: false,
    errorMessage: `入力内容に誤りがあります。\n${detailText}`,
  };
};

export const formatUpdatedPostMessage = (post: PostResponse): string =>
  truncateDiscordMessage(["作品を更新しました。", formatPostDetailSummary(post)].join("\n"));

export const formatDeletedPostMessage = (): string => "作品を削除しました。";

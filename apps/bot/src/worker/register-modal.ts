import { createPostInputSchema, type CreatePostInput, type PostResponse } from "@logeek/shared";
import {
  DISCORD_COMPONENT_TYPE,
  TEXT_INPUT_STYLE,
  type ModalSubmittedComponent,
} from "./discord-types";

export const REGISTER_COMMAND_NAME = "register";
export const REGISTER_MODAL_CUSTOM_ID = "register-post-modal";
export const DISCORD_MESSAGE_MAX_LENGTH = 2000;

export const REGISTER_FIELD_IDS = {
  title: "title",
  url: "url",
  comment: "comment",
  status: "status",
  tags: "tags",
} as const;

export const registerCommandJson = {
  name: REGISTER_COMMAND_NAME,
  options: [
    {
      name: "challenge",
      description: "挑戦中のお題に紐付け、作品登録と同時に挑戦を完了する",
      type: 5,
      required: false,
    },
  ],
  description: "作品をギャラリーに登録します",
  type: 1,
} as const;

/**
 * PR #42 のモーダル仕様（Label type: 18 + TextInput type: 4 / StringSelect type: 3）を
 * Discord HTTP Interaction API v10 JSON で完全再現する。
 *
 * ※ Discord クライアント上で StringSelect に default: true と required: true を併用すると
 *    初期選択のまま送信できなくなる不具合（PR #42 で確認済み）を回避するため、
 *    status の required は false とし、未選択時はスキーマ既定値（wip）を適用する。
 */
export const buildRegisterModalData = (challengeId?: string) => ({
  custom_id: REGISTER_MODAL_CUSTOM_ID + (challengeId ? ":" + challengeId : ""),
  title: (challengeId ? "お題に紐付けて" : "") + "作品を登録",
  components: [
    {
      type: DISCORD_COMPONENT_TYPE.LABEL,
      label: "タイトル",
      component: {
        type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
        custom_id: REGISTER_FIELD_IDS.title,
        style: TEXT_INPUT_STYLE.SHORT,
        required: true,
        max_length: 100,
        placeholder: "例: LoGeek Gallery",
      },
    },
    {
      type: DISCORD_COMPONENT_TYPE.LABEL,
      label: "作品 URL（http / https）",
      component: {
        type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
        custom_id: REGISTER_FIELD_IDS.url,
        style: TEXT_INPUT_STYLE.SHORT,
        required: true,
        placeholder: "https://example.com/my-project",
      },
    },
    {
      type: DISCORD_COMPONENT_TYPE.LABEL,
      label: "一言コメント（任意）",
      component: {
        type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
        custom_id: REGISTER_FIELD_IDS.comment,
        style: TEXT_INPUT_STYLE.PARAGRAPH,
        required: false,
        max_length: 500,
        placeholder: "作品のこだわりやアピールポイントなど",
      },
    },
    {
      type: DISCORD_COMPONENT_TYPE.LABEL,
      label: "公開ステータス",
      component: {
        type: DISCORD_COMPONENT_TYPE.STRING_SELECT,
        custom_id: REGISTER_FIELD_IDS.status,
        placeholder: challengeId
          ? "公開ステータスを選択（未選択時は公開済み）"
          : "公開ステータスを選択（未選択時は開発中）",
        required: false,
        options: challengeId
          ? [
              {
                label: "公開済み",
                value: "published",
                default: true,
              },
            ]
          : [
              {
                label: "開発中",
                value: "wip",
                default: true,
              },
              {
                label: "公開済み",
                value: "published",
              },
            ],
      },
    },
    {
      type: DISCORD_COMPONENT_TYPE.LABEL,
      label: "手動タグ（カンマ区切り・最大10個・任意）",
      component: {
        type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
        custom_id: REGISTER_FIELD_IDS.tags,
        style: TEXT_INPUT_STYLE.SHORT,
        required: false,
        placeholder: "例: TypeScript, Hono, Next.js",
      },
    },
  ],
});

export interface RawRegisterModalFields {
  title: string;
  url: string;
  comment: string;
  status: string;
  tags: string;
  authorDiscordId: string;
}

export const extractRegisterModalFields = (
  components: readonly ModalSubmittedComponent[],
  authorDiscordId: string,
): RawRegisterModalFields => {
  const textValues = new Map<string, string>();
  const selectValues = new Map<string, readonly string[]>();

  const collectInner = (
    comp: { type: number; custom_id?: string; value?: string; values?: string[] } | undefined,
  ): void => {
    if (!comp || !comp.custom_id) return;
    if (comp.type === DISCORD_COMPONENT_TYPE.TEXT_INPUT) {
      textValues.set(comp.custom_id, comp.value ?? "");
    } else if (comp.type === DISCORD_COMPONENT_TYPE.STRING_SELECT) {
      selectValues.set(comp.custom_id, comp.values ?? []);
    }
  };

  for (const top of components) {
    if (top.type === DISCORD_COMPONENT_TYPE.LABEL && "component" in top) {
      collectInner(top.component);
    } else if (top.type === DISCORD_COMPONENT_TYPE.ACTION_ROW && "components" in top) {
      for (const inner of top.components) {
        collectInner(inner);
      }
    }
  }

  const selectedStatuses = selectValues.get(REGISTER_FIELD_IDS.status) ?? [];

  return {
    title: textValues.get(REGISTER_FIELD_IDS.title) ?? "",
    url: textValues.get(REGISTER_FIELD_IDS.url) ?? "",
    comment: textValues.get(REGISTER_FIELD_IDS.comment) ?? "",
    status: selectedStatuses[0] ?? "",
    tags: textValues.get(REGISTER_FIELD_IDS.tags) ?? "",
    authorDiscordId,
  };
};

export type ParseRegisterModalResult =
  { success: true; data: CreatePostInput } | { success: false; errorMessage: string };

const parseTagList = (rawTags: string): string[] => {
  return rawTags
    .split(/[,、]/)
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
};

export const parseRegisterModalInput = (
  fields: RawRegisterModalFields,
  options: { challengeId?: string } = {},
): ParseRegisterModalResult => {
  const normalizedStatus = fields.status.trim().toLowerCase();
  const statusValue =
    normalizedStatus.length > 0 ? normalizedStatus : options.challengeId ? "published" : undefined;

  const candidate = {
    ...(options.challengeId ? { challengeId: options.challengeId } : {}),
    title: fields.title,
    url: fields.url,
    comment: fields.comment,
    status: statusValue,
    tags: parseTagList(fields.tags),
    authorDiscordId: fields.authorDiscordId,
  };

  const result = createPostInputSchema.safeParse(candidate);
  if (result.success) {
    return { success: true, data: result.data };
  }

  const fieldErrors = result.error.flatten().fieldErrors;
  const messages: string[] = [];

  if (fieldErrors.title?.length) messages.push(...fieldErrors.title);
  if (fieldErrors.url?.length) messages.push(...fieldErrors.url);
  if (fieldErrors.comment?.length) messages.push(...fieldErrors.comment);
  if (fieldErrors.status?.length) {
    messages.push(
      options.challengeId
        ? "挑戦を完了する作品は「公開済み」を選択してください。"
        : "公開ステータスは「開発中」または「公開済み」を選択してください。",
    );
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

export const truncateDiscordMessage = (
  content: string,
  maxLength: number = DISCORD_MESSAGE_MAX_LENGTH,
): string => {
  if (content.length <= maxLength) {
    return content;
  }
  return `${content.slice(0, maxLength - 1)}…`;
};

export const formatRegisteredPostMessage = (post: PostResponse): string => {
  const statusLabel = post.status === "published" ? "公開済み" : "開発中";
  const tagsLabel = post.tags.length > 0 ? post.tags.join(", ") : "なし";
  const message = [
    "作品を登録しました！",
    `・タイトル: ${post.title}`,
    ...(post.prompt
      ? [`・お題: ${post.prompt.theme} × ${post.prompt.format} × ${post.prompt.rule}`]
      : []),
    `・URL: ${post.url}`,
    `・ステータス: ${statusLabel}`,
    `・タグ: ${tagsLabel}`,
  ].join("\n");
  return truncateDiscordMessage(message);
};

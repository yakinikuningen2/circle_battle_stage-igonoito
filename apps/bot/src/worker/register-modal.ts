import {
  createPostInputSchema,
  postIdSchema,
  postTeamSchema,
  TEAM_MEMBER_LIMIT,
  TEAM_NAME_MAX_LENGTH,
  type CreatePostInput,
  type PostResponse,
  type PostTeam,
  type Prompt,
} from "@logeek/shared";
import {
  BUTTON_STYLE,
  DISCORD_COMPONENT_TYPE,
  TEXT_INPUT_STYLE,
  type ModalSubmittedComponent,
} from "./discord-types";

export const REGISTER_COMMAND_NAME = "register";
export const REGISTER_MODAL_CUSTOM_ID = "register-post-modal";
export const DISCORD_MESSAGE_MAX_LENGTH = 2000;
export const REGISTER_CHOICE_PREFIX = "register-choice:";
const REGISTER_CHOICE_TTL_MS = 15 * 60 * 1000;
const ownerPattern = /^[1-9][0-9]{0,19}$/;

export function parseRegisterChoice(customId: string, nowMs: number) {
  if (customId.length > 100 || !customId.startsWith(REGISTER_CHOICE_PREFIX)) return null;
  const [mode, owner, challengeId, expires, ...extra] = customId
    .slice(REGISTER_CHOICE_PREFIX.length)
    .split(":");
  if (
    extra.length ||
    (mode !== "complete" && mode !== "continue") ||
    !owner ||
    !ownerPattern.test(owner) ||
    !challengeId ||
    !postIdSchema.safeParse(challengeId).success ||
    !expires ||
    !/^[0-9a-z]{1,10}$/.test(expires)
  )
    return null;
  const expiry = Number.parseInt(expires, 36);
  if (expiry <= nowMs || expiry > nowMs + REGISTER_CHOICE_TTL_MS) return null;
  return { mode, owner, challengeId };
}

export function buildRegisterChoice(active: Prompt & { id: string }, owner: string, nowMs: number) {
  const suffix =
    ":" + owner + ":" + active.id + ":" + (nowMs + REGISTER_CHOICE_TTL_MS).toString(36);
  return {
    content: truncateDiscordMessage(
      `挑戦中のお題：${active.theme} × ${active.format} × ${active.rule}`,
    ),
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
        components: [
          {
            type: DISCORD_COMPONENT_TYPE.BUTTON,
            style: BUTTON_STYLE.PRIMARY,
            label: "このお題の作品として登録（挑戦を完了）",
            custom_id: REGISTER_CHOICE_PREFIX + "complete" + suffix,
          },
          {
            type: DISCORD_COMPONENT_TYPE.BUTTON,
            style: BUTTON_STYLE.SECONDARY,
            label: "お題を付けずに登録（挑戦は続ける）",
            custom_id: REGISTER_CHOICE_PREFIX + "continue" + suffix,
          },
        ],
      },
    ],
  };
}

export const REGISTER_FIELD_IDS = {
  title: "title",
  url: "url",
  comment: "comment",
  status: "status",
  tags: "tags",
  team: "team",
  members: "members",
} as const;

export const registerCommandJson = {
  name: REGISTER_COMMAND_NAME,
  options: [],
  description: "作品をギャラリーに登録します",
  type: 1,
} as const;

// Used only for the scoped test guild after both workers have been upgraded.
export const registerTeamTestCommandJson = {
  ...registerCommandJson,
  options: [],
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

export const REGISTER_SINGLE_MODAL_PREFIX = "reg-form:";

export function buildSingleRegisterModal(buttonId: string, mode: RegisterStatusMode) {
  const [title, url, comment] = buildRegisterModalData().components;
  if (!title || !url || !comment) throw new Error("Missing register fields");

  return {
    custom_id: REGISTER_SINGLE_MODAL_PREFIX + buttonId.slice(REGISTER_STATUS_PREFIX.length),
    title:
      mode === "c"
        ? "お題の作品を公開して登録"
        : mode === "p"
          ? "作品を公開済みで登録"
          : "作品を開発中で登録",
    components: [
      title,
      url,
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "チーム名（任意）",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.team,
          style: TEXT_INPUT_STYLE.SHORT,
          required: false,
          max_length: TEAM_NAME_MAX_LENGTH,
          placeholder: "空欄なら個人投稿",
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "チームメンバー（任意）",
        description: "掲載許可を得た表示名を1行に1人ずつ（最大10人）。作品ページに表示されます。",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: REGISTER_FIELD_IDS.members,
          style: TEXT_INPUT_STYLE.PARAGRAPH,
          required: false,
          max_length: TEAM_MEMBER_LIMIT * (TEAM_NAME_MAX_LENGTH + 2),
          placeholder: "メンバー名を入力して改行",
        },
      },
      comment,
    ],
  };
}

export function parseSeparateRegisterTeam(name: string, rawMembers: string) {
  if (rawMembers.length > TEAM_MEMBER_LIMIT * (TEAM_NAME_MAX_LENGTH + 2))
    return { ok: false } as const;
  const members = rawMembers
    .split(/\r?\n/)
    .map((row) => row.trim())
    .filter(Boolean);
  if (!name.trim() && members.length === 0) return { ok: true, team: undefined } as const;
  if (/(?:<#\d+>|@(here|everyone)\b)/i.test(name + "\n" + rawMembers))
    return { ok: false } as const;
  const result = postTeamSchema.safeParse({ name, members });
  return result.success ? ({ ok: true, team: result.data } as const) : ({ ok: false } as const);
}

export const REGISTER_STATUS_PREFIX = "reg-status:";
export const REGISTER_INLINE_PREFIX = "reg-inline:";
type RegisterStatusMode = "w" | "p" | "c";

export function parseInlineRegisterChoice(customId: string, prefix: string, nowMs: number) {
  if (customId.length > 100 || !customId.startsWith(prefix)) return null;
  const [mode, owner, rawChallenge, expires, ...extra] = customId.slice(prefix.length).split(":");
  if (
    extra.length ||
    (mode !== "w" && mode !== "p" && mode !== "c") ||
    !owner ||
    !ownerPattern.test(owner) ||
    !rawChallenge ||
    (rawChallenge !== "-" && !postIdSchema.safeParse(rawChallenge).success) ||
    (mode === "c" && rawChallenge === "-") ||
    !expires ||
    !/^[0-9a-z]{1,10}$/.test(expires)
  )
    return null;
  const expiry = Number.parseInt(expires, 36);
  if (expiry <= nowMs || expiry > nowMs + REGISTER_CHOICE_TTL_MS) return null;
  return {
    mode,
    owner,
    activeId: rawChallenge === "-" ? undefined : rawChallenge,
    expires,
  } as const;
}

export function buildRegisterStatusChoices(
  active: (Prompt & { id: string }) | null | undefined,
  owner: string,
  nowMs: number,
) {
  const suffix =
    ":" + owner + ":" + (active?.id ?? "-") + ":" + (nowMs + REGISTER_CHOICE_TTL_MS).toString(36);
  const button = (mode: RegisterStatusMode, label: string, style: number) => ({
    type: DISCORD_COMPONENT_TYPE.BUTTON,
    style,
    label,
    custom_id: REGISTER_STATUS_PREFIX + mode + suffix,
  });
  return {
    content: truncateDiscordMessage(
      (active
        ? "挑戦中のお題：" +
          [active.theme, active.format, active.rule].join(" × ") +
          "\nお題の作品は公開して挑戦完了。それ以外は挑戦を続けたまま登録できます。"
        : "作品の公開ステータスを選んでください。") + "\n手動タグは登録後に /edit で追加できます。",
    ),
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
        components: [
          ...(active ? [button("c", "お題の作品として公開・挑戦完了", BUTTON_STYLE.PRIMARY)] : []),
          button("w", active ? "お題なし・開発中" : "開発中", BUTTON_STYLE.SECONDARY),
          button("p", active ? "お題なし・公開済み" : "公開済み", BUTTON_STYLE.SECONDARY),
        ],
      },
    ],
  };
}

const TEAM_INPUT_LIMIT = TEAM_NAME_MAX_LENGTH * (TEAM_MEMBER_LIMIT + 1) + TEAM_MEMBER_LIMIT;
export function parseInlineRegisterTeam(raw: string) {
  if (!raw.trim()) return { ok: true, team: undefined } as const;
  const [name, ...tail] = raw.split(/\r?\n/);
  const members = tail.map((value) => value.trim()).filter(Boolean);
  if (
    raw.length > TEAM_INPUT_LIMIT + TEAM_MEMBER_LIMIT ||
    /(?:<#\d+>|@(here|everyone)\b)/i.test(raw)
  )
    return { ok: false } as const;
  const result = postTeamSchema.safeParse({ name, members });
  return result.success ? ({ ok: true, team: result.data } as const) : ({ ok: false } as const);
}

export interface RawRegisterModalFields {
  title: string;
  url: string;
  comment: string;
  status: string;
  tags: string;
  team?: string;
  members?: string;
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
    ...(textValues.has(REGISTER_FIELD_IDS.team)
      ? { team: textValues.get(REGISTER_FIELD_IDS.team) }
      : {}),
    ...(textValues.has(REGISTER_FIELD_IDS.members)
      ? { members: textValues.get(REGISTER_FIELD_IDS.members) }
      : {}),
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
  options: { challengeId?: string; team?: PostTeam } = {},
): ParseRegisterModalResult => {
  const normalizedStatus = fields.status.trim().toLowerCase();
  const statusValue =
    normalizedStatus.length > 0 ? normalizedStatus : options.challengeId ? "published" : undefined;

  const candidate = {
    ...(options.challengeId ? { challengeId: options.challengeId } : {}),
    ...(options.team ? { team: options.team } : {}),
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
  if (fieldErrors.team?.length) messages.push("チーム名・メンバー名を確認してください。");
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

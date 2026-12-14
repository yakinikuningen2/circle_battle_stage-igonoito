import {
  AUTHOR_DISPLAY_NAME_MAX_LENGTH,
  GITHUB_USERNAME_MAX_LENGTH,
  upsertAuthorProfileInputSchema,
  X_USERNAME_MAX_LENGTH,
  type AuthorProfileResponse,
  type UpsertAuthorProfileInput,
} from "@logeek/shared";
import {
  BUTTON_STYLE,
  DISCORD_COMPONENT_TYPE,
  TEXT_INPUT_STYLE,
  type ModalSubmittedComponent,
} from "../worker/discord-types";
import { truncateDiscordMessage } from "../worker/register-modal";

export const PROFILE_COMMAND_NAME = "profile";
export const PROFILE_OPEN_MODAL_CUSTOM_ID = "profile-open-modal";
export const PROFILE_MODAL_CUSTOM_ID = "profile-upsert-modal";

export const PROFILE_FIELD_IDS = {
  displayName: "display_name",
  githubUsername: "github_username",
  xUsername: "x_username",
} as const;

export const profileCommandJson = {
  name: PROFILE_COMMAND_NAME,
  description: "LoGeek の作者プロフィールを登録・編集します",
  type: 1,
} as const;

export interface DiscordDisplayNameSource {
  member?: {
    nick?: string | null;
    user?: {
      global_name?: string | null;
      username?: string;
    } | null;
  } | null;
  user?: {
    global_name?: string | null;
    username?: string;
  } | null;
}

const truncateDisplayNameSafely = (value: string, maxUtf16Length: number): string => {
  // サロゲートペア絵文字の途中で切断して不正な孤立サロゲートを作らないようコードポイント単位で切り詰める
  let result = "";
  for (const ch of value) {
    if (result.length + ch.length > maxUtf16Length) {
      break;
    }
    result += ch;
  }
  return result;
};

/**
 * Discord Interaction ペイロードから追加の REST 通信なしで表示名候補を取得する。
 * 優先順位: nick → global_name → username（空白のみは除外し 30 文字以内に収める）。
 */
export const resolveDiscordDisplayName = (source: DiscordDisplayNameSource): string | undefined => {
  const candidates = [
    source.member?.nick,
    source.member?.user?.global_name,
    source.user?.global_name,
    source.member?.user?.username,
    source.user?.username,
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return truncateDisplayNameSafely(trimmed, AUTHOR_DISPLAY_NAME_MAX_LENGTH);
    }
  }

  return undefined;
};

export interface BuildProfileModalOptions {
  existingProfile?: AuthorProfileResponse | null;
  fallbackDisplayName?: string;
}

/**
 * 作者プロフィール登録・編集モーダルを構築する。
 * 登録済みの場合は DB の表示名・SNS 名を優先してプリフィルし、
 * 未登録（初回）の場合は Discord から自動取得した表示名を初期値に設定する（本人が変更可能）。
 */
export const buildProfileModalData = (options: BuildProfileModalOptions = {}) => {
  const { existingProfile, fallbackDisplayName } = options;
  const initialDisplayName = existingProfile?.displayName ?? fallbackDisplayName;

  return {
    custom_id: PROFILE_MODAL_CUSTOM_ID,
    title: existingProfile ? "作者プロフィールを編集" : "作者プロフィールを登録",
    components: [
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "表示名（必須・作者ページで公開）",
        description:
          "公開予定: 表示名・入力したGitHub/Xリンク。登録前後の自分の作品と紐づきます（Discord ID非公開）",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: PROFILE_FIELD_IDS.displayName,
          style: TEXT_INPUT_STYLE.SHORT,
          required: true,
          max_length: AUTHOR_DISPLAY_NAME_MAX_LENGTH,
          placeholder: "例: LoGeek太郎（ニックネーム可）",
          ...(initialDisplayName ? { value: initialDisplayName } : {}),
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "GitHub ユーザー名（任意・@なし）",
        description: "入力時のみ https://github.com/〜 リンクを作成します。空欄で未設定／解除。",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: PROFILE_FIELD_IDS.githubUsername,
          style: TEXT_INPUT_STYLE.SHORT,
          required: false,
          max_length: GITHUB_USERNAME_MAX_LENGTH,
          placeholder: "例: octocat",
          ...(existingProfile?.githubUsername ? { value: existingProfile.githubUsername } : {}),
        },
      },
      {
        type: DISCORD_COMPONENT_TYPE.LABEL,
        label: "X（旧Twitter）ユーザー名（任意・@なし）",
        description: "入力時のみ https://x.com/〜 リンクを作成します。空欄で未設定／解除。",
        component: {
          type: DISCORD_COMPONENT_TYPE.TEXT_INPUT,
          custom_id: PROFILE_FIELD_IDS.xUsername,
          style: TEXT_INPUT_STYLE.SHORT,
          required: false,
          max_length: X_USERNAME_MAX_LENGTH,
          placeholder: "例: logeek_dev",
          ...(existingProfile?.xUsername ? { value: existingProfile.xUsername } : {}),
        },
      },
    ],
  };
};

export const formatProfileSummary = (profile: AuthorProfileResponse): string => {
  const githubLabel = profile.githubUrl
    ? `${profile.githubUsername} (${profile.githubUrl})`
    : "未設定";
  const xLabel = profile.xUrl ? `${profile.xUsername} (${profile.xUrl})` : "未設定";
  return [
    `・表示名: ${profile.displayName}`,
    `・GitHub: ${githubLabel}`,
    `・X: ${xLabel}`,
    `・紐づいている作品数: ${profile.postCount}件`,
  ].join("\n");
};

export const buildRegisteredProfilePanelPayload = (profile: AuthorProfileResponse) => ({
  content: truncateDiscordMessage(
    [
      "登録済みの作者プロフィールです。",
      formatProfileSummary(profile),
      "",
      "※ 公開予定項目: 表示名・入力した GitHub / X リンク（登録前後の自分の作品と自動で紐づきます。Discord ID は公開されません）",
    ].join("\n"),
  ),
  components: [
    {
      type: DISCORD_COMPONENT_TYPE.ACTION_ROW,
      components: [
        {
          type: DISCORD_COMPONENT_TYPE.BUTTON,
          style: BUTTON_STYLE.PRIMARY,
          label: "プロフィールを編集",
          custom_id: PROFILE_OPEN_MODAL_CUSTOM_ID,
        },
      ],
    },
  ],
});

export interface RawProfileModalFields {
  displayName: string;
  githubUsername: string;
  xUsername: string;
  discordUserId: string;
}

export const extractProfileModalFields = (
  components: readonly ModalSubmittedComponent[],
  discordUserId: string,
): RawProfileModalFields => {
  const textValues = new Map<string, string>();

  const collectInner = (
    comp: { type: number; custom_id?: string; value?: string } | undefined,
  ): void => {
    if (!comp || !comp.custom_id) return;
    if (comp.type === DISCORD_COMPONENT_TYPE.TEXT_INPUT) {
      textValues.set(comp.custom_id, comp.value ?? "");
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

  return {
    displayName: textValues.get(PROFILE_FIELD_IDS.displayName) ?? "",
    githubUsername: textValues.get(PROFILE_FIELD_IDS.githubUsername) ?? "",
    xUsername: textValues.get(PROFILE_FIELD_IDS.xUsername) ?? "",
    discordUserId,
  };
};

export type ParseProfileModalResult =
  { success: true; data: UpsertAuthorProfileInput } | { success: false; errorMessage: string };

const toNullableTrimmed = (value: string): string | null => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const parseProfileModalInput = (fields: RawProfileModalFields): ParseProfileModalResult => {
  const result = upsertAuthorProfileInputSchema.safeParse({
    discordUserId: fields.discordUserId,
    displayName: fields.displayName,
    githubUsername: toNullableTrimmed(fields.githubUsername),
    xUsername: toNullableTrimmed(fields.xUsername),
  });

  if (result.success) {
    return { success: true, data: result.data };
  }

  const fieldErrors = result.error.flatten().fieldErrors;
  const messages: string[] = [];
  if (fieldErrors.displayName?.length) messages.push(...fieldErrors.displayName);
  if (fieldErrors.githubUsername?.length) messages.push(...fieldErrors.githubUsername);
  if (fieldErrors.xUsername?.length) messages.push(...fieldErrors.xUsername);
  if (fieldErrors.discordUserId?.length) messages.push(...fieldErrors.discordUserId);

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

export const formatSavedProfileMessage = (profile: AuthorProfileResponse): string =>
  truncateDiscordMessage(
    [
      "作者プロフィールを保存しました。",
      formatProfileSummary(profile),
      "",
      "※ 登録前後のあなたの作品は同じ作者プロフィールに紐づきます（Discord ID は非公開です）。",
    ].join("\n"),
  );

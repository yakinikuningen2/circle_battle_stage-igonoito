import { createPostInputSchema, type CreatePostInput, type PostResponse } from "@logeek/shared";
import {
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
} from "discord.js";
import { BackendApiError, type BackendClient } from "../services/backend-client";

export const REGISTER_COMMAND_NAME = "register";
export const REGISTER_MODAL_CUSTOM_ID = "register-post-modal";

export const REGISTER_FIELD_IDS = {
  title: "title",
  url: "url",
  comment: "comment",
  status: "status",
  tags: "tags",
} as const;

export const registerCommandData = new SlashCommandBuilder()
  .setName(REGISTER_COMMAND_NAME)
  .setDescription("作品をギャラリーに登録します");

export const buildRegisterModal = (): ModalBuilder => {
  const titleLabel = new LabelBuilder()
    .setLabel("タイトル")
    .setTextInputComponent(
      new TextInputBuilder()
        .setCustomId(REGISTER_FIELD_IDS.title)
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setMaxLength(100)
        .setPlaceholder("例: LoGeek Gallery"),
    );

  const urlLabel = new LabelBuilder()
    .setLabel("作品 URL（http / https）")
    .setTextInputComponent(
      new TextInputBuilder()
        .setCustomId(REGISTER_FIELD_IDS.url)
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setPlaceholder("https://example.com/my-project"),
    );

  const commentLabel = new LabelBuilder()
    .setLabel("一言コメント（任意）")
    .setTextInputComponent(
      new TextInputBuilder()
        .setCustomId(REGISTER_FIELD_IDS.comment)
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(false)
        .setMaxLength(500)
        .setPlaceholder("作品のこだわりやアピールポイントなど"),
    );

  const statusLabel = new LabelBuilder().setLabel("公開ステータス").setStringSelectMenuComponent(
    // Discord クライアント上で setDefault(true) と setRequired(true) を併用すると
    // 初期選択のまま送信できないため required は false とし、未選択時はスキーマ既定値(wip)を使う
    new StringSelectMenuBuilder()
      .setCustomId(REGISTER_FIELD_IDS.status)
      .setPlaceholder("公開ステータスを選択（未選択時は開発中）")
      .setRequired(false)
      .addOptions(
        new StringSelectMenuOptionBuilder().setLabel("開発中").setValue("wip").setDefault(true),
        new StringSelectMenuOptionBuilder().setLabel("公開済み").setValue("published"),
      ),
  );

  const tagsLabel = new LabelBuilder()
    .setLabel("手動タグ（カンマ区切り・最大10個・任意）")
    .setTextInputComponent(
      new TextInputBuilder()
        .setCustomId(REGISTER_FIELD_IDS.tags)
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setPlaceholder("例: TypeScript, Hono, Next.js"),
    );

  return new ModalBuilder()
    .setCustomId(REGISTER_MODAL_CUSTOM_ID)
    .setTitle("作品を登録")
    .addLabelComponents(titleLabel, urlLabel, commentLabel, statusLabel, tagsLabel);
};

export interface RawRegisterModalFields {
  title: string;
  url: string;
  comment: string;
  status: string;
  tags: string;
  authorDiscordId: string;
}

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
): ParseRegisterModalResult => {
  const normalizedStatus = fields.status.trim().toLowerCase();
  const statusValue = normalizedStatus.length > 0 ? normalizedStatus : undefined;

  const candidate = {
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

  if (fieldErrors.title?.length) {
    messages.push(...fieldErrors.title);
  }
  if (fieldErrors.url?.length) {
    messages.push(...fieldErrors.url);
  }
  if (fieldErrors.comment?.length) {
    messages.push(...fieldErrors.comment);
  }
  if (fieldErrors.status?.length) {
    messages.push("公開ステータスは「開発中」または「公開済み」を選択してください。");
  }
  if (fieldErrors.tags?.length) {
    messages.push(...fieldErrors.tags);
  }
  if (fieldErrors.authorDiscordId?.length) {
    messages.push(...fieldErrors.authorDiscordId);
  }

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

export const DISCORD_MESSAGE_MAX_LENGTH = 2000;

export const truncateDiscordMessage = (
  content: string,
  maxLength: number = DISCORD_MESSAGE_MAX_LENGTH,
): string => {
  if (content.length <= maxLength) {
    return content;
  }
  return `${content.slice(0, maxLength - 1)}…`;
};

const formatRegisteredPostMessage = (post: PostResponse): string => {
  const statusLabel = post.status === "published" ? "公開済み" : "開発中";
  const tagsLabel = post.tags.length > 0 ? post.tags.join(", ") : "なし";
  const message = [
    "作品を登録しました！",
    `・タイトル: ${post.title}`,
    `・URL: ${post.url}`,
    `・ステータス: ${statusLabel}`,
    `・タグ: ${tagsLabel}`,
  ].join("\n");
  return truncateDiscordMessage(message);
};

export const handleRegisterCommand = async (
  interaction: Pick<ChatInputCommandInteraction, "showModal">,
): Promise<void> => {
  await interaction.showModal(buildRegisterModal());
};

export interface RegisterModalSubmitInteraction {
  fields: {
    getTextInputValue: (customId: string) => string;
    getStringSelectValues: (customId: string) => readonly string[];
  };
  user: {
    id: string;
  };
  reply: (options: { content: string; flags: MessageFlags.Ephemeral }) => Promise<unknown>;
  deferReply: (options?: { flags?: MessageFlags.Ephemeral }) => Promise<unknown>;
  editReply: (options: { content: string }) => Promise<unknown>;
  deleteReply: () => Promise<unknown>;
  followUp: (options: { content: string; flags: MessageFlags.Ephemeral }) => Promise<unknown>;
}

export const handleRegisterModalSubmit = async (
  interaction: RegisterModalSubmitInteraction,
  backendClient: BackendClient,
): Promise<void> => {
  const selectedStatuses = interaction.fields.getStringSelectValues(REGISTER_FIELD_IDS.status);
  const parsed = parseRegisterModalInput({
    title: interaction.fields.getTextInputValue(REGISTER_FIELD_IDS.title),
    url: interaction.fields.getTextInputValue(REGISTER_FIELD_IDS.url),
    comment: interaction.fields.getTextInputValue(REGISTER_FIELD_IDS.comment),
    status: selectedStatuses[0] ?? "",
    tags: interaction.fields.getTextInputValue(REGISTER_FIELD_IDS.tags),
    authorDiscordId: interaction.user.id,
  });

  if (!parsed.success) {
    await interaction.reply({
      content: truncateDiscordMessage(parsed.errorMessage),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // 成功時は通常メッセージとしてチャンネルに残すため、非エフェメラルで3秒以内に保留応答する
  await interaction.deferReply();

  let created: PostResponse;
  try {
    created = await backendClient.createPost(parsed.data);
  } catch (error: unknown) {
    const content =
      error instanceof BackendApiError
        ? error.userMessage
        : "作品の登録中にエラーが発生しました。時間をおいて再度お試しください。";
    // エラー時は非エフェメラルの保留応答を削除し、本人だけにエフェメラルで通知する
    try {
      await interaction.deleteReply();
    } catch {
      // 保留応答の削除に失敗しても、本人へのエラー通知を優先する
    }
    await interaction.followUp({
      content: truncateDiscordMessage(content),
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.editReply({
    content: formatRegisteredPostMessage(created),
  });
};

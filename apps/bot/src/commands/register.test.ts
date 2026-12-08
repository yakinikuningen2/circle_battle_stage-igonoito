import { ComponentType, MessageFlags } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { BackendApiError, type BackendClient } from "../services/backend-client";
import {
  DISCORD_MESSAGE_MAX_LENGTH,
  REGISTER_FIELD_IDS,
  REGISTER_MODAL_CUSTOM_ID,
  buildRegisterModal,
  handleRegisterCommand,
  handleRegisterModalSubmit,
  parseRegisterModalInput,
} from "./register";

const createModalInteraction = (
  textValues: Record<string, string>,
  selectValues: Record<string, string[]> = { [REGISTER_FIELD_IDS.status]: ["wip"] },
  userId = "999888777666",
) => ({
  fields: {
    getTextInputValue: (customId: string) => textValues[customId] ?? "",
    getStringSelectValues: (customId: string) => selectValues[customId] ?? [],
  },
  user: { id: userId },
  reply: vi.fn().mockResolvedValue(undefined),
  deferReply: vi.fn().mockResolvedValue(undefined),
  editReply: vi.fn().mockResolvedValue(undefined),
  deleteReply: vi.fn().mockResolvedValue(undefined),
  followUp: vi.fn().mockResolvedValue(undefined),
});

describe("register command & modal", () => {
  it("buildRegisterModal は5つのラベルコンポーネントを持ち、公開ステータスはプルダウン選択式でデフォルトが開発中になっている", () => {
    const modal = buildRegisterModal().toJSON();

    expect(modal.custom_id).toBe(REGISTER_MODAL_CUSTOM_ID);
    expect(modal.components).toHaveLength(5);

    const statusLabel = modal.components[3];
    expect(statusLabel).toBeDefined();
    expect(statusLabel?.type).toBe(ComponentType.Label);
    if (!statusLabel || statusLabel.type !== ComponentType.Label) {
      throw new Error("Expected Label component");
    }
    expect(statusLabel.label).toBe("公開ステータス");
    expect(statusLabel.component.type).toBe(ComponentType.StringSelect);
    if (statusLabel.component.type !== ComponentType.StringSelect) {
      throw new Error("Expected StringSelect component");
    }

    expect(statusLabel.component.custom_id).toBe(REGISTER_FIELD_IDS.status);
    expect(statusLabel.component.required).toBe(false);
    expect(statusLabel.component.options).toEqual([
      {
        label: "開発中",
        value: "wip",
        default: true,
      },
      {
        label: "公開済み",
        value: "published",
      },
    ]);
  });

  it("handleRegisterCommand はモーダルを表示する", async () => {
    const showModal = vi.fn().mockResolvedValue(undefined);

    await handleRegisterCommand({ showModal });

    expect(showModal).toHaveBeenCalledTimes(1);
    const modal = showModal.mock.calls[0]?.[0];
    expect(modal.toJSON().custom_id).toBe(REGISTER_MODAL_CUSTOM_ID);
  });

  it("parseRegisterModalInput はカンマ・読点区切りのタグと省略時のデフォルトステータスを解釈する", () => {
    const result = parseRegisterModalInput({
      title: "  サンプル作品  ",
      url: "https://example.com/sample",
      comment: "  テストコメント  ",
      status: "",
      tags: " TypeScript, Hono、Next.js , ",
      authorDiscordId: "1234567890",
    });

    expect(result).toEqual({
      success: true,
      data: {
        title: "サンプル作品",
        url: "https://example.com/sample",
        comment: "テストコメント",
        status: "wip",
        tags: ["TypeScript", "Hono", "Next.js"],
        authorDiscordId: "1234567890",
      },
    });
  });

  it.each([
    { selectedValues: ["wip"], expectedStatus: "wip" as const, expectedLabel: "開発中" },
    { selectedValues: [], expectedStatus: "wip" as const, expectedLabel: "開発中" },
    {
      selectedValues: ["published"],
      expectedStatus: "published" as const,
      expectedLabel: "公開済み",
    },
  ])(
    "公開ステータス $selectedValues の正常入力で POST /api/posts を呼び出し日本語のステータスで返信する",
    async ({ selectedValues, expectedStatus, expectedLabel }) => {
      const interaction = createModalInteraction(
        {
          [REGISTER_FIELD_IDS.title]: "LoGeek App",
          [REGISTER_FIELD_IDS.url]: "https://example.com/app",
          [REGISTER_FIELD_IDS.comment]: "作りました",
          [REGISTER_FIELD_IDS.tags]: "React, TypeScript",
        },
        {
          [REGISTER_FIELD_IDS.status]: selectedValues,
        },
      );
      const backendClient: BackendClient = {
        createPost: vi.fn().mockResolvedValue({
          id: "11111111-1111-4111-8111-111111111111",
          title: "LoGeek App",
          url: "https://example.com/app",
          comment: "作りました",
          status: expectedStatus,
          tags: ["React", "TypeScript"],
          ogpImageUrl: null,
          createdAt: "2026-12-08T00:00:00.000Z",
          updatedAt: "2026-12-08T00:00:00.000Z",
        }),
      };

      await handleRegisterModalSubmit(interaction, backendClient);

      expect(interaction.deferReply).toHaveBeenCalledTimes(1);
      expect(interaction.deferReply).toHaveBeenCalledWith();
      expect(backendClient.createPost).toHaveBeenCalledWith({
        title: "LoGeek App",
        url: "https://example.com/app",
        comment: "作りました",
        status: expectedStatus,
        tags: ["React", "TypeScript"],
        authorDiscordId: "999888777666",
      });
      expect(interaction.editReply).toHaveBeenCalledTimes(1);
      expect(interaction.reply).not.toHaveBeenCalled();
      expect(interaction.deleteReply).not.toHaveBeenCalled();
      expect(interaction.followUp).not.toHaveBeenCalled();
      const replyArg = interaction.editReply.mock.calls[0]?.[0] as { content: string };
      expect(replyArg.content).toContain("作品を登録しました");
      expect(replyArg.content).toContain("LoGeek App");
      expect(replyArg.content).toContain("https://example.com/app");
      expect(replyArg.content).toContain(`・ステータス: ${expectedLabel}`);
      expect(replyArg.content).not.toContain("(wip)");
      expect(replyArg.content).not.toContain("(published)");
    },
  );

  it.each(["javascript:alert(1)", "ftp://example.com/file", "invalid-url"])(
    "不正な URL (%s) の場合は API を呼ばずエフェメラルでバリデーションエラーを返す",
    async (invalidUrl) => {
      const interaction = createModalInteraction(
        {
          [REGISTER_FIELD_IDS.title]: "不正URLテスト",
          [REGISTER_FIELD_IDS.url]: invalidUrl,
          [REGISTER_FIELD_IDS.comment]: "",
          [REGISTER_FIELD_IDS.tags]: "",
        },
        {
          [REGISTER_FIELD_IDS.status]: ["wip"],
        },
      );
      const backendClient: BackendClient = {
        createPost: vi.fn(),
      };

      await handleRegisterModalSubmit(interaction, backendClient);

      expect(backendClient.createPost).not.toHaveBeenCalled();
      expect(interaction.deferReply).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledTimes(1);
      const replyArg = interaction.reply.mock.calls[0]?.[0] as {
        content: string;
        flags: number;
      };
      expect(replyArg.flags).toBe(MessageFlags.Ephemeral);
      expect(replyArg.content).toContain("入力内容に誤りがあります");
    },
  );

  it("不正な公開ステータスの場合は API を呼ばずエラーを返す", async () => {
    const interaction = createModalInteraction(
      {
        [REGISTER_FIELD_IDS.title]: "ステータス不正テスト",
        [REGISTER_FIELD_IDS.url]: "https://example.com/ok",
        [REGISTER_FIELD_IDS.comment]: "",
        [REGISTER_FIELD_IDS.tags]: "",
      },
      {
        [REGISTER_FIELD_IDS.status]: ["draft"],
      },
    );
    const backendClient: BackendClient = {
      createPost: vi.fn(),
    };

    await handleRegisterModalSubmit(interaction, backendClient);

    expect(backendClient.createPost).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledTimes(1);
    const replyArg = interaction.reply.mock.calls[0]?.[0] as { content: string };
    expect(replyArg.content).toContain("「開発中」または「公開済み」");
  });

  it.each([
    {
      label: "バックエンド通信失敗",
      error: new BackendApiError({
        message: "secret-token-leak",
        userMessage: "バックエンド API に接続できませんでした。時間をおいて再度お試しください。",
      }),
      expectedMessage: "バックエンド API に接続できませんでした。時間をおいて再度お試しください。",
    },
    {
      label: "API 認証エラー",
      error: new BackendApiError({
        message: "auth failed",
        statusCode: 403,
        userMessage: "作品登録 API との認証に失敗しました。管理者に連絡してください。",
      }),
      expectedMessage: "作品登録 API との認証に失敗しました。管理者に連絡してください。",
    },
  ])(
    "$label 時は保留応答を削除し、エフェメラルで安全なエラーメッセージを返す",
    async ({ error, expectedMessage }) => {
      const interaction = createModalInteraction(
        {
          [REGISTER_FIELD_IDS.title]: "通信エラーテスト",
          [REGISTER_FIELD_IDS.url]: "https://example.com/ok",
          [REGISTER_FIELD_IDS.comment]: "",
          [REGISTER_FIELD_IDS.tags]: "",
        },
        {
          [REGISTER_FIELD_IDS.status]: ["wip"],
        },
      );
      const backendClient: BackendClient = {
        createPost: vi.fn().mockRejectedValue(error),
      };

      await handleRegisterModalSubmit(interaction, backendClient);

      expect(interaction.deferReply).toHaveBeenCalledWith();
      expect(interaction.deleteReply).toHaveBeenCalledTimes(1);
      expect(interaction.editReply).not.toHaveBeenCalled();
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
        content: expectedMessage,
        flags: MessageFlags.Ephemeral,
      });
    },
  );

  it("API エラー時に deleteReply が失敗してもエフェメラルでエラーを通知する", async () => {
    const interaction = createModalInteraction(
      {
        [REGISTER_FIELD_IDS.title]: "削除失敗テスト",
        [REGISTER_FIELD_IDS.url]: "https://example.com/ok",
        [REGISTER_FIELD_IDS.comment]: "",
        [REGISTER_FIELD_IDS.tags]: "",
      },
      {
        [REGISTER_FIELD_IDS.status]: ["wip"],
      },
    );
    interaction.deleteReply.mockRejectedValue(new Error("Unknown Message"));
    const backendClient: BackendClient = {
      createPost: vi.fn().mockRejectedValue(new Error("unexpected failure")),
    };

    await handleRegisterModalSubmit(interaction, backendClient);

    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith({
      content: "作品の登録中にエラーが発生しました。時間をおいて再度お試しください。",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("長い URL 入力時でも API には切り詰めず送信し、Discord 返信は 2000 文字以内に収める", async () => {
    const longUrl = `https://example.com/${"a".repeat(2100)}`;
    const interaction = createModalInteraction(
      {
        [REGISTER_FIELD_IDS.title]: "長大URLテスト",
        [REGISTER_FIELD_IDS.url]: longUrl,
        [REGISTER_FIELD_IDS.comment]: "",
        [REGISTER_FIELD_IDS.tags]: "TypeScript, Hono",
      },
      {
        [REGISTER_FIELD_IDS.status]: ["published"],
      },
    );
    const createPostMock = vi.fn().mockResolvedValue({
      id: "11111111-1111-4111-8111-111111111111",
      title: "長大URLテスト",
      url: longUrl,
      comment: "",
      status: "published",
      tags: ["TypeScript", "Hono"],
      ogpImageUrl: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    });

    await handleRegisterModalSubmit(interaction, { createPost: createPostMock });

    expect(createPostMock).toHaveBeenCalledWith(expect.objectContaining({ url: longUrl }));
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    const replyArg = interaction.editReply.mock.calls[0]?.[0] as { content: string };
    expect(replyArg.content.length).toBeLessThanOrEqual(DISCORD_MESSAGE_MAX_LENGTH);
    expect(replyArg.content).toContain("作品を登録しました！");
    expect(replyArg.content.endsWith("…")).toBe(true);
  });
});

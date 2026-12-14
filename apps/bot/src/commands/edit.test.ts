import type { OwnedPostResponse } from "@logeek/shared";
import { describe, expect, it } from "vitest";
import {
  buildAuthorPostSelectPayload,
  buildDeleteConfirmationPayload,
  buildEditDeleteAskCustomId,
  buildEditDeleteConfirmCustomId,
  buildEditModalCustomId,
  buildEditOpenModalCustomId,
  buildEditPostModalData,
  buildEditStatusCustomId,
  buildPostActionPanelPayload,
  computeEditModalBaseline,
  EDIT_BACK_TO_LIST_CUSTOM_ID,
  EDIT_DELETE_CANCEL_CUSTOM_ID,
  EDIT_SELECT_POST_CUSTOM_ID,
  parseEditComponentCustomId,
  parseEditModalCustomId,
  parseEditModalInput,
} from "./edit";

const POST_ID = "550e8400-e29b-41d4-a716-446655440001";

const samplePost: OwnedPostResponse = {
  id: POST_ID,
  title: "LoGeek WIP アプリ",
  url: "https://example.com/wip-app",
  comment: "開発中です",
  status: "wip",
  tags: ["Hono", "TypeScript"],
  manualTags: ["TypeScript"],
  ogpImageUrl: null,
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
};

describe("edit command helpers", () => {
  it("custom_id を厳密に解析し、不正な UUID や改ざん値を拒否する", () => {
    expect(parseEditComponentCustomId(EDIT_SELECT_POST_CUSTOM_ID)).toEqual({
      kind: "select_post",
    });
    expect(parseEditComponentCustomId(EDIT_BACK_TO_LIST_CUSTOM_ID)).toEqual({
      kind: "back_to_list",
    });
    expect(parseEditComponentCustomId(EDIT_DELETE_CANCEL_CUSTOM_ID)).toEqual({
      kind: "cancel_delete",
    });
    expect(parseEditComponentCustomId(buildEditOpenModalCustomId(POST_ID.toUpperCase()))).toEqual({
      kind: "open_modal",
      postId: POST_ID,
    });
    expect(parseEditComponentCustomId(buildEditStatusCustomId("published", POST_ID))).toEqual({
      kind: "toggle_status",
      postId: POST_ID,
      nextStatus: "published",
    });
    expect(parseEditComponentCustomId(buildEditDeleteAskCustomId(POST_ID))).toEqual({
      kind: "ask_delete",
      postId: POST_ID,
    });
    expect(parseEditComponentCustomId(buildEditDeleteConfirmCustomId(POST_ID))).toEqual({
      kind: "confirm_delete",
      postId: POST_ID,
    });

    // 改ざん・不正形式はすべて null
    expect(parseEditComponentCustomId("edit-post-open-modal:not-a-uuid")).toBeNull();
    expect(parseEditComponentCustomId("edit-post-open-modal:../admin")).toBeNull();
    expect(parseEditComponentCustomId(`edit-post-status:archived:${POST_ID}`)).toBeNull();
    expect(parseEditComponentCustomId("edit-post-delete-confirm:12345")).toBeNull();

    const baseline = computeEditModalBaseline(samplePost);
    const fullCustomId = buildEditModalCustomId("full", POST_ID, baseline);
    expect(fullCustomId.length).toBeLessThanOrEqual(100);
    expect(parseEditModalCustomId(fullCustomId)).toEqual({
      mode: "full",
      postId: POST_ID,
      baseline,
    });
    expect(parseEditModalCustomId(buildEditModalCustomId("partial", POST_ID))).toEqual({
      mode: "partial",
      postId: POST_ID,
    });
    expect(parseEditModalCustomId("edit-post-modal:f:not-a-uuid:" + "0".repeat(40))).toBeNull();
    expect(parseEditModalCustomId(`edit-post-modal:f:${POST_ID}:invalid-hash`)).toBeNull();
    expect(parseEditModalCustomId("edit-post-modal:unknown:" + POST_ID)).toBeNull();
  });

  it("作品一覧セレクトメニューを構築し、0件案内と25件上限・文字数切り詰めを適用する", () => {
    const empty = buildAuthorPostSelectPayload([]);
    expect(empty.components).toEqual([]);
    expect(empty.content).toContain("登録されていません");

    const manyPosts = Array.from({ length: 30 }, (_, i) => ({
      ...samplePost,
      id: `550e8400-e29b-41d4-a716-${String(i + 1).padStart(12, "0")}`,
      title: `非常に長いタイトル_${"あ".repeat(120)}_${i}`,
      url: `https://example.com/${"x".repeat(120)}/${i}`,
    }));
    const payload = buildAuthorPostSelectPayload(manyPosts);
    expect(payload.content).toContain("直近 25 件");
    const select = (
      payload.components[0] as {
        components: Array<{ options: Array<{ label: string; description: string }> }>;
      }
    ).components[0]!;
    expect(select.options).toHaveLength(25);
    expect(select.options[0]!.label.length).toBeLessThanOrEqual(100);
    expect(select.options[0]!.description.length).toBeLessThanOrEqual(100);
  });

  it("アクションパネルと削除確認パネルを構築する", () => {
    const wipPanel = buildPostActionPanelPayload(samplePost);
    expect(wipPanel.content).toContain("LoGeek WIP アプリ");
    const wipButtons = (
      wipPanel.components[0] as { components: Array<{ label: string; custom_id: string }> }
    ).components;
    expect(wipButtons.map((b) => b.label)).toEqual([
      "内容を編集",
      "公開済みに切替",
      "削除する",
      "作品一覧へ戻る",
    ]);

    const publishedPanel = buildPostActionPanelPayload({ ...samplePost, status: "published" });
    const pubButtons = (publishedPanel.components[0] as { components: Array<{ label: string }> })
      .components;
    expect(pubButtons[1]?.label).toBe("開発中に切替");

    const confirm = buildDeleteConfirmationPayload(samplePost);
    expect(confirm.content).toContain("本当に削除しますか");
    const confirmButtons = (
      confirm.components[0] as { components: Array<{ label: string; custom_id: string }> }
    ).components;
    expect(confirmButtons.map((b) => b.custom_id)).toEqual([
      buildEditDeleteConfirmCustomId(POST_ID),
      EDIT_DELETE_CANCEL_CUSTOM_ID,
    ]);
  });

  it("編集モーダルは手動タグのみをプリフィルし、full モードでは変更項目だけを PATCH 対象にする", () => {
    const prefilledModal = buildEditPostModalData(POST_ID, samplePost);
    const parsedCustomId = parseEditModalCustomId(prefilledModal.custom_id);
    expect(parsedCustomId?.mode).toBe("full");
    expect(parsedCustomId?.baseline).toBeDefined();
    // 自動タグ("Hono")は含まれず、手動タグ("TypeScript")のみプリフィルされる
    expect(prefilledModal.components[4]?.component).toMatchObject({ value: "TypeScript" });

    // コメントだけ変更した場合：title / url / status / tags は未変更のため送信対象から除外される
    const commentOnly = parseEditModalInput(
      {
        title: samplePost.title,
        url: samplePost.url,
        comment: "コメントだけ修正しました",
        status: "",
        tags: "TypeScript",
        authorDiscordId: "12345",
      },
      "full",
      parsedCustomId?.baseline,
    );
    expect(commentOnly).toEqual({
      success: true,
      data: {
        comment: "コメントだけ修正しました",
        authorDiscordId: "12345",
      },
    });
    if (commentOnly.success) {
      expect("title" in commentOnly.data).toBe(false);
      expect("url" in commentOnly.data).toBe(false);
      expect("status" in commentOnly.data).toBe(false);
      expect("tags" in commentOnly.data).toBe(false);
    }

    // 変更なしのまま送信した場合はエラーにして不要な PATCH を防ぐ
    const unchanged = parseEditModalInput(
      {
        title: samplePost.title,
        url: samplePost.url,
        comment: samplePost.comment,
        status: "wip",
        tags: "TypeScript",
        authorDiscordId: "12345",
      },
      "full",
      parsedCustomId?.baseline,
    );
    expect(unchanged.success).toBe(false);
    if (!unchanged.success) {
      expect(unchanged.errorMessage).toContain("更新する項目を1つ以上指定してください");
    }

    // full モードでコメント・手動タグを空欄にすれば明示的にクリアできる
    const cleared = parseEditModalInput(
      {
        title: "更新後タイトル",
        url: "https://example.com/deployed",
        comment: "",
        status: "",
        tags: "",
        authorDiscordId: "12345",
      },
      "full",
      parsedCustomId?.baseline,
    );
    expect(cleared).toEqual({
      success: true,
      data: {
        title: "更新後タイトル",
        url: "https://example.com/deployed",
        comment: "",
        tags: [],
        authorDiscordId: "12345",
      },
    });

    // 不正URLスキームは拒否
    const invalidUrl = parseEditModalInput(
      {
        title: "更新後タイトル",
        url: "javascript:alert(1)",
        comment: "ok",
        status: "published",
        tags: "TypeScript",
        authorDiscordId: "12345",
      },
      "full",
      parsedCustomId?.baseline,
    );
    expect(invalidUrl.success).toBe(false);
    if (!invalidUrl.success) {
      expect(invalidUrl.errorMessage).toContain("httpまたはhttps");
    }

    // partial モードでは入力項目のみ送信し、全空欄は拒否
    const partialModal = buildEditPostModalData(POST_ID);
    expect(partialModal.custom_id).toBe(buildEditModalCustomId("partial", POST_ID));

    const partialValid = parseEditModalInput(
      {
        title: "",
        url: "https://example.com/new-deploy",
        comment: "",
        status: "published",
        tags: "",
        authorDiscordId: "12345",
      },
      "partial",
    );
    expect(partialValid).toEqual({
      success: true,
      data: {
        url: "https://example.com/new-deploy",
        status: "published",
        authorDiscordId: "12345",
      },
    });

    const partialEmpty = parseEditModalInput(
      {
        title: "",
        url: "",
        comment: "",
        status: "",
        tags: ", 、 ,",
        authorDiscordId: "12345",
      },
      "partial",
    );
    expect(partialEmpty.success).toBe(false);
    if (!partialEmpty.success) {
      expect(partialEmpty.errorMessage).toContain("更新する項目を1つ以上指定してください");
    }

    // partial モードで URL のみ入力しタグ欄に区切り文字のみが入っていても未入力項目・tags を上書きしない
    const partialUrlOnly = parseEditModalInput(
      {
        title: "   ",
        url: "https://example.com/only-url",
        comment: "   ",
        status: "",
        tags: ", 、",
        authorDiscordId: "12345",
      },
      "partial",
    );
    expect(partialUrlOnly).toEqual({
      success: true,
      data: {
        url: "https://example.com/only-url",
        authorDiscordId: "12345",
      },
    });
    if (partialUrlOnly.success) {
      expect("title" in partialUrlOnly.data).toBe(false);
      expect("comment" in partialUrlOnly.data).toBe(false);
      expect("status" in partialUrlOnly.data).toBe(false);
      expect("tags" in partialUrlOnly.data).toBe(false);
    }
  });
});

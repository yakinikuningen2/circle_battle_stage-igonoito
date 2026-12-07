import { describe, expect, it } from "vitest";
import { apiErrorResponseSchema } from "./error-schema";

describe("apiErrorResponseSchema", () => {
  it("統一エラーレスポンスをパースできる", () => {
    const parsed = apiErrorResponseSchema.parse({
      error: {
        code: "BAD_REQUEST",
        message: "入力値が不正です",
        details: {
          url: ["有効なURLを入力してください"],
        },
      },
    });

    expect(parsed.error.code).toBe("BAD_REQUEST");
    expect(parsed.error.details?.url).toEqual(["有効なURLを入力してください"]);
  });

  it("汎用4xx用の CLIENT_ERROR コードをパースできる", () => {
    const parsed = apiErrorResponseSchema.parse({
      error: {
        code: "CLIENT_ERROR",
        message: "リクエストを処理できませんでした",
      },
    });

    expect(parsed.error.code).toBe("CLIENT_ERROR");
  });

  it("未知のエラーコードや空メッセージを拒否する", () => {
    expect(() =>
      apiErrorResponseSchema.parse({
        error: {
          code: "UNKNOWN_ERROR",
          message: "error",
        },
      }),
    ).toThrow();

    expect(() =>
      apiErrorResponseSchema.parse({
        error: {
          code: "NOT_FOUND",
          message: "",
        },
      }),
    ).toThrow();
  });
});

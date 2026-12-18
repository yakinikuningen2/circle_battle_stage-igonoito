import {
  apiErrorResponseSchema,
  authorPostsListResponseSchema,
  authorProfileLookupResponseSchema,
  authorProfileResponseSchema,
  ownedPostResponseSchema,
  postIdSchema,
  postResponseSchema,
  type AuthorPostsListResponse,
  type AuthorPostsQueryInput,
  type AuthorProfileLookupResponse,
  type AuthorProfileQueryInput,
  type AuthorProfileResponse,
  type CreatePostInput,
  type DeletePostInput,
  type OwnedPostResponse,
  type PostResponse,
  type UpdatePostInput,
  type UpsertAuthorProfileInput,
} from "@logeek/shared";

const DEFAULT_TIMEOUT_MS = 10_000;
export const UNKNOWN_REGISTRATION_MESSAGE =
  "登録結果を確認できませんでした。すでに登録されている可能性があります。再送前に作品一覧を確認してください。";
export const DUPLICATE_POST_URL_MESSAGE =
  "同じURLの作品をすでに登録しています。既存の作品を編集するには `/edit` を使ってください。";
export const CHALLENGE_POST_NOT_PUBLISHED_MESSAGE =
  "この作品は開発中です。`/edit` で公開してから、`/register` をもう一度実行し、「お題の作品として公開・挑戦完了」を選んでください。";
export const UNKNOWN_UPDATE_MESSAGE =
  "更新結果を確認できませんでした。すでに反映されている可能性があります。再操作前に作品一覧を確認してください。";
export const UNKNOWN_DELETE_MESSAGE =
  "削除結果を確認できませんでした。すでに削除されている可能性があります。再操作前に作品一覧を確認してください。";
export const UNKNOWN_FETCH_POSTS_MESSAGE =
  "作品の取得に失敗しました。しばらく待ってから再度お試しください。";
export const UNKNOWN_PROFILE_FETCH_MESSAGE =
  "プロフィールの取得に失敗しました。しばらく待ってから再度お試しください。";
export const UNKNOWN_PROFILE_SAVE_MESSAGE =
  "プロフィールの保存結果を確認できませんでした。すでに反映されている可能性があります。再度 `/profile` で現在の内容を確認してください。";
const REGISTERED_WITHOUT_DETAILS_MESSAGE =
  "作品は登録されました。詳細を表示できなかったため、作品一覧で確認してください。";
const UPDATED_WITHOUT_DETAILS_MESSAGE =
  "作品は更新されました。詳細を表示できなかったため、作品一覧で確認してください。";
export const POST_NOT_FOUND_MESSAGE =
  "指定された作品が見つかりません。すでに削除されている可能性があります。";
export const POST_FORBIDDEN_MESSAGE = "この作品を操作する権限がありません。";
const INTERNAL_AUTH_ERROR_SERVER_MESSAGE = "内部API認証に失敗しました";

export class BackendApiError extends Error {
  readonly statusCode?: number;
  readonly code?: string;
  readonly userMessage: string;

  constructor(options: {
    message: string;
    userMessage: string;
    statusCode?: number;
    code?: string;
  }) {
    super(options.message);
    this.name = "BackendApiError";
    this.userMessage = options.userMessage;
    this.statusCode = options.statusCode;
    this.code = options.code;
  }
}

export interface BackendRequestOptions {
  timeoutMs?: number;
}

export interface BackendClient {
  createPost: (input: CreatePostInput) => Promise<PostResponse>;
  listAuthorPosts: (
    input: AuthorPostsQueryInput,
    requestOptions?: BackendRequestOptions,
  ) => Promise<AuthorPostsListResponse>;
  getOwnedPost: (
    postId: string,
    input: AuthorPostsQueryInput,
    requestOptions?: BackendRequestOptions,
  ) => Promise<OwnedPostResponse>;
  updatePost: (
    postId: string,
    input: UpdatePostInput,
    requestOptions?: BackendRequestOptions,
  ) => Promise<PostResponse>;
  deletePost: (
    postId: string,
    input: DeletePostInput,
    requestOptions?: BackendRequestOptions,
  ) => Promise<void>;
  getAuthorProfile: (
    input: AuthorProfileQueryInput,
    requestOptions?: BackendRequestOptions,
  ) => Promise<AuthorProfileLookupResponse>;
  upsertAuthorProfile: (
    input: UpsertAuthorProfileInput,
    requestOptions?: BackendRequestOptions,
  ) => Promise<AuthorProfileResponse>;
}

export interface CreateBackendClientOptions {
  baseUrl: string;
  internalApiSecret: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const createAbortError = (): Error => {
  const error = new Error("Request aborted due to timeout");
  error.name = "AbortError";
  return error;
};

const isAbortError = (error: unknown, signal: AbortSignal): boolean => {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
};

const raceWithAbort = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    throw createAbortError();
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
};

const buildEndpointUrl = (baseUrl: string, pathSuffix: string): string => {
  const url = new URL(baseUrl);
  url.search = "";
  url.hash = "";
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${normalizedPath}${pathSuffix}`;
  return url.toString();
};

export const buildPostsEndpointUrl = (baseUrl: string): string => {
  return buildEndpointUrl(baseUrl, "/api/posts");
};

const normalizeValidatedPostId = (postId: string): string => {
  const parsed = postIdSchema.safeParse(postId);
  if (!parsed.success) {
    throw new BackendApiError({
      message: "Invalid post ID",
      userMessage: "指定された作品IDが不正です。",
      statusCode: 400,
      code: "VALIDATION_ERROR",
    });
  }
  return encodeURIComponent(parsed.data.toLowerCase());
};

const parseErrorBody = async (
  res: Response,
  signal: AbortSignal,
): Promise<{ code?: string; message?: string; details?: Record<string, string[]> } | null> => {
  try {
    const json: unknown = await raceWithAbort(res.json(), signal);
    const parsed = apiErrorResponseSchema.safeParse(json);
    if (!parsed.success) {
      return null;
    }
    return parsed.data.error;
  } catch (error: unknown) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    return null;
  }
};

const buildBadRequestUserMessage = (
  errorBody: { message?: string; details?: Record<string, string[]> } | null,
): string => {
  if (!errorBody) {
    return "入力内容に誤りがあります。入力項目を確認して再度お試しください。";
  }

  const fieldMessages = errorBody.details
    ? Object.values(errorBody.details)
        .flat()
        .filter((msg) => msg.trim().length > 0)
    : [];

  if (fieldMessages.length > 0) {
    return `入力内容に誤りがあります。\n${fieldMessages.map((msg) => `・${msg}`).join("\n")}`;
  }

  return "入力内容に誤りがあります。入力項目を確認して再度お試しください。";
};

const drainResponseBody = async (response: Response): Promise<void> => {
  try {
    await response.arrayBuffer();
  } catch {
    // ignore body drain error
  }
};

export const createBackendClient = (options: CreateBackendClientOptions): BackendClient => {
  const postsEndpointUrl = buildPostsEndpointUrl(options.baseUrl);
  const internalAuthorPostsUrl = buildEndpointUrl(options.baseUrl, "/api/internal/posts/mine");
  const internalAuthorProfileUrl = buildEndpointUrl(options.baseUrl, "/api/internal/authors/me");
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  const sendJsonRequest = async (params: {
    url: string;
    method: "POST" | "PUT" | "PATCH" | "DELETE";
    body: unknown;
    timeoutMs?: number;
    unknownMessage: string;
    authErrorMessage: string;
    treat403AsOwnershipError?: boolean;
  }): Promise<{ response: Response; controller: AbortController; clearTimer: () => void }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, params.timeoutMs ?? defaultTimeoutMs);
    const clearTimer = () => clearTimeout(timer);

    let response: Response;
    try {
      response = await raceWithAbort(
        fetchFn(params.url, {
          method: params.method,
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Secret": options.internalApiSecret,
          },
          body: JSON.stringify(params.body),
          signal: controller.signal,
        }),
        controller.signal,
      );
    } catch (error: unknown) {
      clearTimer();
      if (isAbortError(error, controller.signal)) {
        throw new BackendApiError({
          message: "Backend API request timed out",
          userMessage: params.unknownMessage,
        });
      }
      throw new BackendApiError({
        message: "Backend API network error",
        userMessage: params.unknownMessage,
      });
    }

    if (!response.ok) {
      let errorBody: {
        code?: string;
        message?: string;
        details?: Record<string, string[]>;
      } | null;
      try {
        errorBody = await parseErrorBody(response, controller.signal);
      } catch {
        // HTTP status is already known even if the error body cannot be read.
        errorBody = null;
      } finally {
        clearTimer();
      }

      if (
        response.status === 409 &&
        errorBody?.code === "DUPLICATE_POST_URL" &&
        (params.method === "POST" || params.method === "PATCH")
      ) {
        throw new BackendApiError({
          message: "Backend API rejected a duplicate work URL",
          userMessage: DUPLICATE_POST_URL_MESSAGE,
          statusCode: response.status,
          code: errorBody.code,
        });
      }

      if (
        response.status === 409 &&
        errorBody?.code === "CHALLENGE_POST_NOT_PUBLISHED" &&
        params.method === "POST"
      ) {
        throw new BackendApiError({
          message: "Backend API rejected an unpublished challenge work",
          userMessage: CHALLENGE_POST_NOT_PUBLISHED_MESSAGE,
          statusCode: response.status,
          code: errorBody.code,
        });
      }

      if (response.status === 400) {
        throw new BackendApiError({
          message: "Backend API rejected invalid input",
          userMessage: buildBadRequestUserMessage(errorBody),
          statusCode: response.status,
          code: errorBody?.code,
        });
      }

      if (response.status === 404) {
        throw new BackendApiError({
          message: "Backend API resource not found",
          userMessage: POST_NOT_FOUND_MESSAGE,
          statusCode: response.status,
          code: errorBody?.code,
        });
      }

      if (response.status === 401) {
        throw new BackendApiError({
          message: "Backend API authentication failed",
          userMessage: params.authErrorMessage,
          statusCode: response.status,
          code: errorBody?.code,
        });
      }

      if (response.status === 403) {
        const isInternalAuthFailure =
          !params.treat403AsOwnershipError ||
          errorBody?.message === INTERNAL_AUTH_ERROR_SERVER_MESSAGE;
        throw new BackendApiError({
          message: isInternalAuthFailure
            ? "Backend API authentication failed"
            : "Backend API ownership check failed",
          userMessage: isInternalAuthFailure ? params.authErrorMessage : POST_FORBIDDEN_MESSAGE,
          statusCode: response.status,
          code: errorBody?.code,
        });
      }

      throw new BackendApiError({
        message: `Backend API returned status ${response.status}`,
        userMessage: params.unknownMessage,
        statusCode: response.status,
        code: errorBody?.code,
      });
    }

    return { response, controller, clearTimer };
  };

  return {
    createPost: async (input: CreatePostInput): Promise<PostResponse> => {
      const { response, controller, clearTimer } = await sendJsonRequest({
        url: postsEndpointUrl,
        method: "POST",
        body: input,
        unknownMessage: UNKNOWN_REGISTRATION_MESSAGE,
        authErrorMessage: "作品登録 API との認証に失敗しました。管理者に連絡してください。",
      });

      try {
        if (response.status !== 201) {
          await drainResponseBody(response);
          throw new BackendApiError({
            message: `Backend API returned unexpected success status ${response.status}`,
            userMessage: UNKNOWN_REGISTRATION_MESSAGE,
            statusCode: response.status,
          });
        }

        let rawBody: unknown;
        try {
          rawBody = await raceWithAbort(response.json(), controller.signal);
        } catch (error: unknown) {
          if (isAbortError(error, controller.signal)) {
            throw new BackendApiError({
              message: "Backend API response body timed out",
              userMessage: REGISTERED_WITHOUT_DETAILS_MESSAGE,
              statusCode: response.status,
            });
          }
          throw new BackendApiError({
            message: "Backend API returned non-JSON response",
            userMessage: REGISTERED_WITHOUT_DETAILS_MESSAGE,
            statusCode: response.status,
          });
        }

        const parsed = postResponseSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new BackendApiError({
            message: "Backend API response failed schema validation",
            userMessage: REGISTERED_WITHOUT_DETAILS_MESSAGE,
            statusCode: response.status,
          });
        }

        return parsed.data;
      } finally {
        clearTimer();
      }
    },

    listAuthorPosts: async (
      input: AuthorPostsQueryInput,
      requestOptions?: BackendRequestOptions,
    ): Promise<AuthorPostsListResponse> => {
      const { response, controller, clearTimer } = await sendJsonRequest({
        url: internalAuthorPostsUrl,
        method: "POST",
        body: input,
        timeoutMs: requestOptions?.timeoutMs,
        unknownMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
        authErrorMessage: "バックエンド API との認証に失敗しました。管理者に連絡してください。",
      });

      try {
        if (response.status !== 200) {
          await drainResponseBody(response);
          throw new BackendApiError({
            message: `Backend API returned unexpected success status ${response.status}`,
            userMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
            statusCode: response.status,
          });
        }

        let rawBody: unknown;
        try {
          rawBody = await raceWithAbort(response.json(), controller.signal);
        } catch {
          throw new BackendApiError({
            message: "Backend API returned unreadable author posts response",
            userMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
            statusCode: response.status,
          });
        }

        const parsed = authorPostsListResponseSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new BackendApiError({
            message: "Backend API author posts response failed schema validation",
            userMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
            statusCode: response.status,
          });
        }

        return parsed.data;
      } finally {
        clearTimer();
      }
    },

    getOwnedPost: async (
      postId: string,
      input: AuthorPostsQueryInput,
      requestOptions?: BackendRequestOptions,
    ): Promise<OwnedPostResponse> => {
      const safePostId = normalizeValidatedPostId(postId);
      const { response, controller, clearTimer } = await sendJsonRequest({
        url: buildEndpointUrl(options.baseUrl, `/api/internal/posts/${safePostId}/owned`),
        method: "POST",
        body: input,
        timeoutMs: requestOptions?.timeoutMs,
        unknownMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
        authErrorMessage: "バックエンド API との認証に失敗しました。管理者に連絡してください。",
        treat403AsOwnershipError: true,
      });

      try {
        if (response.status !== 200) {
          await drainResponseBody(response);
          throw new BackendApiError({
            message: `Backend API returned unexpected success status ${response.status}`,
            userMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
            statusCode: response.status,
          });
        }

        let rawBody: unknown;
        try {
          rawBody = await raceWithAbort(response.json(), controller.signal);
        } catch {
          throw new BackendApiError({
            message: "Backend API returned unreadable owned post response",
            userMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
            statusCode: response.status,
          });
        }

        const parsed = ownedPostResponseSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new BackendApiError({
            message: "Backend API owned post response failed schema validation",
            userMessage: UNKNOWN_FETCH_POSTS_MESSAGE,
            statusCode: response.status,
          });
        }

        return parsed.data;
      } finally {
        clearTimer();
      }
    },

    updatePost: async (
      postId: string,
      input: UpdatePostInput,
      requestOptions?: BackendRequestOptions,
    ): Promise<PostResponse> => {
      const safePostId = normalizeValidatedPostId(postId);
      const { response, controller, clearTimer } = await sendJsonRequest({
        url: buildEndpointUrl(options.baseUrl, `/api/posts/${safePostId}`),
        method: "PATCH",
        body: input,
        timeoutMs: requestOptions?.timeoutMs,
        unknownMessage: UNKNOWN_UPDATE_MESSAGE,
        authErrorMessage: "バックエンド API との認証に失敗しました。管理者に連絡してください。",
        treat403AsOwnershipError: true,
      });

      try {
        if (response.status !== 200) {
          await drainResponseBody(response);
          throw new BackendApiError({
            message: `Backend API returned unexpected success status ${response.status}`,
            userMessage: UNKNOWN_UPDATE_MESSAGE,
            statusCode: response.status,
          });
        }

        let rawBody: unknown;
        try {
          rawBody = await raceWithAbort(response.json(), controller.signal);
        } catch (error: unknown) {
          if (isAbortError(error, controller.signal)) {
            throw new BackendApiError({
              message: "Backend API response body timed out",
              userMessage: UPDATED_WITHOUT_DETAILS_MESSAGE,
              statusCode: response.status,
            });
          }
          throw new BackendApiError({
            message: "Backend API returned non-JSON response",
            userMessage: UPDATED_WITHOUT_DETAILS_MESSAGE,
            statusCode: response.status,
          });
        }

        const parsed = postResponseSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new BackendApiError({
            message: "Backend API update response failed schema validation",
            userMessage: UPDATED_WITHOUT_DETAILS_MESSAGE,
            statusCode: response.status,
          });
        }

        return parsed.data;
      } finally {
        clearTimer();
      }
    },

    deletePost: async (
      postId: string,
      input: DeletePostInput,
      requestOptions?: BackendRequestOptions,
    ): Promise<void> => {
      const safePostId = normalizeValidatedPostId(postId);
      const { response, clearTimer } = await sendJsonRequest({
        url: buildEndpointUrl(options.baseUrl, `/api/posts/${safePostId}`),
        method: "DELETE",
        body: input,
        timeoutMs: requestOptions?.timeoutMs,
        unknownMessage: UNKNOWN_DELETE_MESSAGE,
        authErrorMessage: "バックエンド API との認証に失敗しました。管理者に連絡してください。",
        treat403AsOwnershipError: true,
      });

      try {
        await drainResponseBody(response);
        if (response.status !== 204) {
          throw new BackendApiError({
            message: `Backend API returned unexpected delete status ${response.status}`,
            userMessage: UNKNOWN_DELETE_MESSAGE,
            statusCode: response.status,
          });
        }
      } finally {
        clearTimer();
      }
    },

    getAuthorProfile: async (
      input: AuthorProfileQueryInput,
      requestOptions?: BackendRequestOptions,
    ): Promise<AuthorProfileLookupResponse> => {
      const { response, controller, clearTimer } = await sendJsonRequest({
        url: internalAuthorProfileUrl,
        method: "POST",
        body: input,
        timeoutMs: requestOptions?.timeoutMs,
        unknownMessage: UNKNOWN_PROFILE_FETCH_MESSAGE,
        authErrorMessage: "バックエンド API との認証に失敗しました。管理者に連絡してください。",
      });

      try {
        if (response.status !== 200) {
          await drainResponseBody(response);
          throw new BackendApiError({
            message: `Backend API returned unexpected profile lookup status ${response.status}`,
            userMessage: UNKNOWN_PROFILE_FETCH_MESSAGE,
            statusCode: response.status,
          });
        }

        let rawBody: unknown;
        try {
          rawBody = await raceWithAbort(response.json(), controller.signal);
        } catch {
          throw new BackendApiError({
            message: "Backend API returned unreadable author profile response",
            userMessage: UNKNOWN_PROFILE_FETCH_MESSAGE,
            statusCode: response.status,
          });
        }

        const parsed = authorProfileLookupResponseSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new BackendApiError({
            message: "Backend API author profile lookup response failed schema validation",
            userMessage: UNKNOWN_PROFILE_FETCH_MESSAGE,
            statusCode: response.status,
          });
        }

        return parsed.data;
      } finally {
        clearTimer();
      }
    },

    upsertAuthorProfile: async (
      input: UpsertAuthorProfileInput,
      requestOptions?: BackendRequestOptions,
    ): Promise<AuthorProfileResponse> => {
      const { response, controller, clearTimer } = await sendJsonRequest({
        url: internalAuthorProfileUrl,
        method: "PUT",
        body: input,
        timeoutMs: requestOptions?.timeoutMs,
        unknownMessage: UNKNOWN_PROFILE_SAVE_MESSAGE,
        authErrorMessage: "バックエンド API との認証に失敗しました。管理者に連絡してください。",
      });

      try {
        if (response.status !== 200) {
          await drainResponseBody(response);
          throw new BackendApiError({
            message: `Backend API returned unexpected profile save status ${response.status}`,
            userMessage: UNKNOWN_PROFILE_SAVE_MESSAGE,
            statusCode: response.status,
          });
        }

        let rawBody: unknown;
        try {
          rawBody = await raceWithAbort(response.json(), controller.signal);
        } catch {
          throw new BackendApiError({
            message: "Backend API returned unreadable author profile save response",
            userMessage: UNKNOWN_PROFILE_SAVE_MESSAGE,
            statusCode: response.status,
          });
        }

        const parsed = authorProfileResponseSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new BackendApiError({
            message: "Backend API author profile save response failed schema validation",
            userMessage: UNKNOWN_PROFILE_SAVE_MESSAGE,
            statusCode: response.status,
          });
        }

        return parsed.data;
      } finally {
        clearTimer();
      }
    },
  };
};

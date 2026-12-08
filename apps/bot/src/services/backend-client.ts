import {
  apiErrorResponseSchema,
  postResponseSchema,
  type CreatePostInput,
  type PostResponse,
} from "@logeek/shared";

const DEFAULT_TIMEOUT_MS = 10_000;
export const UNKNOWN_REGISTRATION_MESSAGE =
  "登録結果を確認できませんでした。すでに登録されている可能性があります。再送前に作品一覧を確認してください。";
const REGISTERED_WITHOUT_DETAILS_MESSAGE =
  "作品は登録されました。詳細を表示できなかったため、作品一覧で確認してください。";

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

export interface BackendClient {
  createPost: (input: CreatePostInput) => Promise<PostResponse>;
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

export const buildPostsEndpointUrl = (baseUrl: string): string => {
  const url = new URL(baseUrl);
  url.search = "";
  url.hash = "";
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${normalizedPath}/api/posts`;
  return url.toString();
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

export const createBackendClient = (options: CreateBackendClientOptions): BackendClient => {
  const endpointUrl = buildPostsEndpointUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  return {
    createPost: async (input: CreatePostInput): Promise<PostResponse> => {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);

      try {
        let response: Response;
        try {
          response = await raceWithAbort(
            fetchFn(endpointUrl, {
              method: "POST",
              redirect: "error",
              headers: {
                "Content-Type": "application/json",
                "X-Internal-Secret": options.internalApiSecret,
              },
              body: JSON.stringify(input),
              signal: controller.signal,
            }),
            controller.signal,
          );
        } catch (error: unknown) {
          if (isAbortError(error, controller.signal)) {
            throw new BackendApiError({
              message: "Backend API request timed out",
              userMessage: UNKNOWN_REGISTRATION_MESSAGE,
            });
          }
          throw new BackendApiError({
            message: "Backend API network error",
            userMessage: UNKNOWN_REGISTRATION_MESSAGE,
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
          }

          if (response.status === 400) {
            throw new BackendApiError({
              message: "Backend API rejected invalid input",
              userMessage: buildBadRequestUserMessage(errorBody),
              statusCode: response.status,
              code: errorBody?.code,
            });
          }

          if (response.status === 401 || response.status === 403) {
            throw new BackendApiError({
              message: "Backend API authentication failed",
              userMessage: "作品登録 API との認証に失敗しました。管理者に連絡してください。",
              statusCode: response.status,
              code: errorBody?.code,
            });
          }

          throw new BackendApiError({
            message: `Backend API returned status ${response.status}`,
            userMessage: UNKNOWN_REGISTRATION_MESSAGE,
            statusCode: response.status,
            code: errorBody?.code,
          });
        }

        if (response.status !== 201) {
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
        clearTimeout(timer);
      }
    },
  };
};

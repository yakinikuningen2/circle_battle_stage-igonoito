import type { ApiErrorCode } from "@logeek/shared";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export class AppError extends Error {
  readonly statusCode: ContentfulStatusCode;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, string[]>;

  constructor(options: {
    statusCode: ContentfulStatusCode;
    code: ApiErrorCode;
    message: string;
    details?: Record<string, string[]>;
  }) {
    super(options.message);
    this.name = "AppError";
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.details = options.details;
  }
}

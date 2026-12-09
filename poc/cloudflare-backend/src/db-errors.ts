export class DbTimeoutError extends Error {
  readonly connectionClosed: boolean;

  constructor(connectionClosed: boolean) {
    super("DB operation timed out");
    this.name = "DbTimeoutError";
    this.connectionClosed = connectionClosed;
  }
}

export class SimulatedTransactionError extends Error {
  readonly connectionClosed: boolean;

  constructor(connectionClosed = false) {
    super("Simulated transaction error");
    this.name = "SimulatedTransactionError";
    this.connectionClosed = connectionClosed;
  }
}

/**
 * PoC 独自実装: 実データロールバック検証用の意図的例外。
 * トランザクション内で posts / tags / post_tags を書き込んだ直後に送出し、
 * PostgreSQL の ROLLBACK 後に実データが一切残らないことを検証する。
 */
export class RollbackProbeError extends Error {
  readonly rolledBackPostId: string;
  readonly rolledBackTags: string[];
  readonly connectionClosed: boolean;

  constructor(options: {
    rolledBackPostId: string;
    rolledBackTags: string[];
    connectionClosed?: boolean;
  }) {
    super("Simulated CRUD rollback probe");
    this.name = "RollbackProbeError";
    this.rolledBackPostId = options.rolledBackPostId;
    this.rolledBackTags = options.rolledBackTags;
    this.connectionClosed = options.connectionClosed ?? false;
  }
}

export class DbConnectionError extends Error {
  readonly originalName: string;
  readonly pgCode?: string;
  readonly connectionClosed: boolean;

  constructor(options: { originalName: string; pgCode?: string; connectionClosed: boolean }) {
    super("DB connection error");
    this.name = "DbConnectionError";
    this.originalName = options.originalName;
    this.pgCode = options.pgCode;
    this.connectionClosed = options.connectionClosed;
  }
}

export const extractSafeErrorMeta = (error: unknown): { originalName: string; pgCode?: string } => {
  if (error instanceof Error) {
    const maybeCode = "code" in error ? error.code : undefined;
    const pgCode =
      typeof maybeCode === "string" && /^[0-9A-Z]{5}$/.test(maybeCode) ? maybeCode : undefined;
    return {
      originalName: error.name || "Error",
      ...(pgCode ? { pgCode } : {}),
    };
  }
  return { originalName: "UnknownError" };
};

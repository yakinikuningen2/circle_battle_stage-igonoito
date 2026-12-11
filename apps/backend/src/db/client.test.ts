import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "./client";
import { postIdempotencyKeys, postTags, posts, tags } from "./schema";

describe("db schema and client", () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;

  afterEach(async () => {
    await closeDb();
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("DATABASE_URL 未設定時に getDb がエラーを投げる", () => {
    delete process.env.DATABASE_URL;
    expect(() => getDb()).toThrow("DATABASE_URL is not set");
  });

  it("posts・tags・postTags・postIdempotencyKeys テーブルが定義されている", () => {
    expect(posts).toBeDefined();
    expect(tags).toBeDefined();
    expect(postTags).toBeDefined();
    expect(postIdempotencyKeys).toBeDefined();
  });

  it("post_idempotency_keys のカラム・制約・インデックスが設計どおり定義されている", () => {
    const config = getTableConfig(postIdempotencyKeys);

    expect(config.name).toBe("post_idempotency_keys");
    expect(config.columns.map((column) => column.name)).toEqual([
      "key",
      "request_hash",
      "post_id",
      "response_payload",
      "created_at",
      "expires_at",
    ]);

    const columnsByName = new Map(config.columns.map((column) => [column.name, column]));
    expect(columnsByName.get("key")?.primary).toBe(true);
    expect(columnsByName.get("key")?.notNull).toBe(true);
    expect(columnsByName.get("request_hash")?.notNull).toBe(true);
    expect(columnsByName.get("post_id")?.notNull).toBe(false);
    expect(columnsByName.get("post_id")?.isUnique).toBe(true);
    expect(columnsByName.get("response_payload")?.notNull).toBe(false);
    expect(columnsByName.get("created_at")?.notNull).toBe(true);
    expect(columnsByName.get("created_at")?.hasDefault).toBe(true);
    expect(columnsByName.get("expires_at")?.notNull).toBe(true);
    expect(columnsByName.get("expires_at")?.hasDefault).toBe(false);

    expect(config.foreignKeys).toHaveLength(1);
    const fk = config.foreignKeys[0];
    expect(fk?.onDelete).toBe("set null");
    const fkRef = fk?.reference();
    expect(fkRef?.columns.map((column) => column.name)).toEqual(["post_id"]);
    expect(fkRef?.foreignColumns.map((column) => column.name)).toEqual(["id"]);
    expect(getTableConfig(fkRef!.foreignTable).name).toBe("posts");

    expect(config.indexes.map((idx) => idx.config.name)).toEqual([
      "post_idempotency_keys_expires_at_idx",
    ]);

    expect(config.checks).toHaveLength(1);
    const checkConstraint = config.checks[0];
    expect(checkConstraint?.name).toBe("post_idempotency_keys_post_id_payload_check");
    const checkSql = new PgDialect().sqlToQuery(checkConstraint!.value).sql;
    expect(checkSql).toBe(
      `"post_idempotency_keys"."post_id" IS NULL OR ("post_idempotency_keys"."response_payload" IS NOT NULL AND jsonb_typeof("post_idempotency_keys"."response_payload") = 'object')`,
    );
  });
});

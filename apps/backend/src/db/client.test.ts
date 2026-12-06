import { afterEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "./client";
import { postTags, posts, tags } from "./schema";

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

  it("posts・tags・postTags テーブルが定義されている", () => {
    expect(posts).toBeDefined();
    expect(tags).toBeDefined();
    expect(postTags).toBeDefined();
  });
});

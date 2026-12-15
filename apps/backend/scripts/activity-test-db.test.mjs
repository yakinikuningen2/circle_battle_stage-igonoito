import { describe, expect, it, vi } from "vitest";
import { initializeActivityTestDb, readActivityTestUrl } from "./activity-test-db.mjs";

const fresh = { database: "logeek_activity_test", loopback: true, empty_public: true };
const queryStub = (target = fresh) =>
  vi.fn(async (sql) => (sql.includes("current_database()") ? { rows: [target] } : { rows: [] }));

describe("local activity DB guard", () => {
  it("permits only the dedicated database URL on the local machine", () => {
    const configured = "postgresql://localhost:5432/logeek_activity_test";
    expect(readActivityTestUrl(configured)).toBe(configured);
    expect(() => readActivityTestUrl("postgresql://localhost/dev")).toThrow("LOCAL_PG_TEST_URL");
    expect(() => readActivityTestUrl(configured + "?application_name=test")).toThrow(
      "without URL options",
    );
    expect(() => readActivityTestUrl("postgresql://example.test/logeek_activity_test")).toThrow(
      "LOCAL_PG_TEST_URL",
    );
  });

  it.each([
    { ...fresh, database: "dev" },
    { ...fresh, loopback: false },
    { ...fresh, empty_public: false },
  ])("completes no migration when the DB guard fails (%j)", async (target) => {
    const query = queryStub(target);
    await expect(initializeActivityTestDb({ query }, ["test migration"])).rejects.toThrow(
      "fresh local",
    );
    expect(query).not.toHaveBeenCalledWith("test migration");
    expect(query).toHaveBeenLastCalledWith("ROLLBACK");
  });

  it("puts migrations in the same transaction as the check", async () => {
    const query = queryStub();
    await initializeActivityTestDb({ query }, ["migration one", "migration two"]);
    expect(query.mock.calls[0]).toEqual(["BEGIN"]);
    expect(query.mock.calls.slice(-3)).toEqual([["migration one"], ["migration two"], ["COMMIT"]]);
  });
});

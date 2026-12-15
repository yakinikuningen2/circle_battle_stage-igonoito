const databaseName = "logeek_activity_test";
const loopback = ["127.0.0.1", "localhost", "[::1]"];

export function readActivityTestUrl(value) {
  // Do not let URL parsing errors echo the source URL (it may include credentials).
  const rejected = () =>
    new Error(
      "LOCAL_PG_TEST_URL must point to the local logeek_activity_test DB without URL options",
    );
  let url;
  try {
    url = new URL(value);
  } catch {
    throw rejected();
  }
  if (
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    !loopback.includes(url.hostname) ||
    url.pathname !== "/" + databaseName ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw rejected();
  }
  return value;
}

export async function initializeActivityTestDb(client, migrations) {
  await client.query("BEGIN");
  try {
    // Serialize concurrent runs so the second cannot see the same empty schema.
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock(739146587)");
    const {
      rows: [target],
    } = await client.query(
      `SELECT pg_catalog.current_database() AS database,
        pg_catalog.inet_server_addr() IN ('127.0.0.1'::inet, '::1'::inet) AS loopback,
        EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public'
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid)
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = n.oid)
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_type t WHERE t.typnamespace = n.oid)
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension e WHERE e.extnamespace = n.oid)
        ) AS empty_public`,
    );
    if (target?.database !== databaseName || !target.loopback || !target.empty_public) {
      throw new Error("Refusing to migrate: a fresh local logeek_activity_test DB is required");
    }
    for (const migration of migrations) await client.query(migration);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

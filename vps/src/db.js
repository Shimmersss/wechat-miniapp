const { Pool } = require("pg");
const { databaseUrl } = require("./config");

function createPool(connectionString, runtime = false) {
  databaseUrl(connectionString, runtime ? "DATABASE_URL" : "MIGRATION_DATABASE_URL");
  return new Pool({
    connectionString,
    application_name: runtime ? "erp-api" : "erp-migration",
    options: runtime
      ? "-c role=service_role -c search_path=public -c timezone=UTC -c statement_timeout=20000"
      : "-c search_path=public -c timezone=UTC",
    max: runtime ? Number(process.env.PG_POOL_MAX || 8) : 1,
    connectionTimeoutMillis: 5000,
  });
}

function createRpc(pool) {
  const identifier = /^[a-z][a-z0-9_]*$/;
  return async function rpc(name, args) {
    // Call sites are business handlers, never client-supplied SQL or function names.
    const entries = Object.entries(args || {}).filter(([, value]) => value !== undefined);
    if (!identifier.test(name) || entries.some(([key]) => !identifier.test(key)))
      throw new Error("数据库函数标识无效");
    const slots = entries.map(([key], index) => `${key} => $${index + 1}`);
    const values = entries.map(([, value]) =>
      value !== null && typeof value === "object" ? JSON.stringify(value) : value
    );
    const result = await pool.query(`SELECT to_jsonb(public.${name}(${slots.join(", ")})) AS value`, values);
    return result.rows[0]?.value ?? null;
  };
}

module.exports = { createPool, createRpc };

const { reserveEmptyTarget } = require("./empty-target");
const { createPool } = require("./db");
const { migrations, compareHistory } = require("./schema");
const { STAFF_ROLES, ROLE_LABELS, ROLE_PERMISSIONS, defaultVisibleFields } = require("../../miniprogram/constants/roles");

async function readStatus(client, entries = migrations()) {
  const { rows: [row] } = await client.query("SELECT to_regclass('vps_meta.schema_migrations') IS NOT NULL AS present");
  const applied = row.present ? await client.query("SELECT version, sha256 FROM vps_meta.schema_migrations") : { rows: [] };
  return compareHistory(entries, applied.rows);
}

async function checkOwner(client) {
  const { rows: [row] } = await client.query(`
    SELECT current_user=session_user AND db.datdba=r.oid AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb
      OR r.rolbypassrls OR r.rolreplication) AND NOT pg_has_role(r.oid,'service_role','MEMBER') AS ok
    FROM pg_roles r CROSS JOIN pg_database db WHERE db.datname=current_database() AND r.rolname=session_user
  `);
  if (!row?.ok) throw Error("迁移必须使用独立、非管理员的数据库所有者账号");
}

async function migrate(pool, onApplied = version => console.log(`已应用 ${version}`), { blankOnly = false } = {}) {
  const entries = migrations();
  const client = await pool.connect();
  try {
    await checkOwner(client);
    if (blankOnly) {
      const { rows: [lock] } = await client.query("SELECT pg_try_advisory_lock(hashtext('erp-vps-schema')) AS ok");
      if (!lock.ok) throw Error("测试库已有迁移或备份占用，请另建空库");
      await reserveEmptyTarget(client);
    } else {
      await client.query("SELECT pg_advisory_lock(hashtext('erp-vps-schema'))");
    }
    const status = await readStatus(client, entries);
    if (!status.compatible)
      throw Error("迁移记录有未知版本、缺口或已应用内容被修改，请检查 migrate:status");
    const pending = new Set(status.pending);
    await client.query("CREATE SCHEMA IF NOT EXISTS vps_meta");
    await client.query(`
      CREATE TABLE IF NOT EXISTS vps_meta.schema_migrations (
        version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const { version, sql, sha256 } of entries) {
      if (!pending.has(version)) continue;
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO vps_meta.schema_migrations(version, sha256) VALUES ($1, $2)", [version, sha256]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${version} 执行失败（${error.code || "SQL"}）`, { cause: error });
      }
      onApplied(version);
    }
    await client.query(`
      INSERT INTO public.roles(role_key, label, permissions, visible_fields)
      SELECT role_key, label, permissions, visible_fields
      FROM jsonb_to_recordset($1::jsonb) AS defaults(role_key text, label text, permissions jsonb, visible_fields jsonb)
      ON CONFLICT (role_key) DO NOTHING
    `, [JSON.stringify(STAFF_ROLES.map((role) => ({
      role_key: role,
      label: ROLE_LABELS[role],
      permissions: ROLE_PERMISSIONS[role],
      visible_fields: defaultVisibleFields(role),
    })))]);
  } finally {
    // This pool is dedicated to migrations. Dispose of the locked connection.
    client.release(true);
  }
}

if (require.main === module) {
  (async () => {
    const pool = createPool(process.env.MIGRATION_DATABASE_URL);
    try {
      const args = process.argv.slice(2);
      if (!args.length) return await migrate(pool);
      if (args.length !== 1 || args[0] !== "--status") throw Error("仅支持 --status 或不带参数执行迁移");
      const status = await readStatus(pool);
      console.log(JSON.stringify(status, null, 2));
      if (!status.current) process.exitCode = status.compatible ? 2 : 1;
    } finally {
      await pool.end();
    }
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { migrate, readStatus, checkOwner };

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { createPool } = require("./db");
const { STAFF_ROLES, ROLE_LABELS, ROLE_PERMISSIONS, defaultVisibleFields } = require("../../miniprogram/constants/roles");

const root = path.resolve(__dirname, "../..");
const migrations = path.join(root, "cloudbase/migrations");

async function migrate(pool) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('xiamu-vps-schema'))");
    await client.query("CREATE SCHEMA IF NOT EXISTS vps_meta");
    await client.query(`
      CREATE TABLE IF NOT EXISTS vps_meta.schema_migrations (
        version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const files = await fs.readdir(migrations);
    const ordered = [
      ["00000000000000_storage.sql", path.join(root, "vps/sql/storage.sql")],
      ...files.filter((name) => /^\d{14}_.+\.sql$/.test(name)).sort()
        .map((name) => [name, path.join(migrations, name)]),
    ];
    const applied = await client.query("SELECT version, sha256 FROM vps_meta.schema_migrations");
    const history = new Map(applied.rows.map(({ version, sha256 }) => [version, sha256]));
    for (const [version, file] of ordered) {
      const sql = await fs.readFile(file, "utf8");
      const sha256 = createHash("sha256").update(sql).digest("hex");
      if (history.has(version)) {
        if (history.get(version) !== sha256) throw new Error(`已应用迁移内容发生变化：${version}`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO vps_meta.schema_migrations(version, sha256) VALUES ($1, $2)", [version, sha256]);
        await client.query("COMMIT");
        console.log(`已应用 ${version}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${version}: ${error.message}`, { cause: error });
      }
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
      await migrate(pool);
    } finally {
      await pool.end();
    }
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { migrate };

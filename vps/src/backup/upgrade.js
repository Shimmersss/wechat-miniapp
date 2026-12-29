const { targets, preflight } = require("./test-targets");
const { verifyBackup } = require("./index");
const { tableDigest } = require("./database");
const { createPool } = require("../db");
const { SetupError } = require("../config");
const { migrate, readStatus } = require("../migrate");
const { inspectDatabase } = require("../readiness");
const { verifyRelease, routesFrom, runtimePath } = require("../release");

const key = row => JSON.stringify([row.schema, row.name]);

async function layout(client) {
  const { rows } = await client.query(`
    SELECT n.nspname AS schema, c.relname AS name, pg_get_userbyid(c.relowner) AS owner,
           array_agg(a.attname::text ORDER BY a.attnum) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
     WHERE left(n.nspname,3)<>'pg_' AND n.nspname<>'information_schema'
       AND c.relkind IN ('r','p') AND NOT c.relispartition
     GROUP BY n.nspname, c.relname, c.relowner
  `);
  return new Map(rows.map(row => [key(row), row]));
}

async function compareOriginal(client, report, original, versions) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const current = await layout(client);
    const status = await readStatus(client);
    if (!status.current) throw new SetupError("迁移记录与运行版本不符，请保留演练库排查");
    for (const table of report.tables) {
      const label = /^[a-z][a-z_0-9]*$/.test(table.name) ? "（" + table.name + "）" : "";
      const previous = original.get(key(table)), now = current.get(key(table));
      if (!previous || !now || now.owner !== table.owner || !previous.columns.every(c => now.columns.includes(c)))
        throw new SetupError("升级后有原表、列或所有者变化" + label + "，请保留演练库核对兼容性");
      const history = table.schema === "vps_meta" && table.name === "schema_migrations";
      const digest = await tableDigest(client, table.schema, table.name, previous.columns, history ? versions : undefined);
      if (digest.count !== table.count || digest.sha256 !== table.sha256)
        throw new SetupError("升级后原表的行数或内容发生变化" + label + "，请保留演练库核对数据转换");
    }
    await client.query("COMMIT");
    return { tables: current.size, migrations: status.applied };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function rehearse(dir, settings = process.env) {
  // 长时间解密与恢复之间保持同一组连接信息。
  const env = { ...settings };
  const test = targets(env, { restore: true });
  const release = verifyRelease();
  if (routesFrom(runtimePath).size !== release.routes) throw new SetupError("请重新构建 VPS 路由");
  await preflight(test);
  return verifyBackup(dir, true, env, async (client, report, result) => {
    const initial = await readStatus(client);
    if (!initial.compatible || !initial.applied)
      throw new SetupError("备份中的迁移历史与当前版本不兼容，请保留演练库检查 migrate:status");
    const original = await layout(client);
    const versions = (await client.query("SELECT version FROM vps_meta.schema_migrations")).rows.map(r => r.version);
    const owner = createPool(env.TEST_MIGRATION_DATABASE_URL);
    const app = createPool(env.TEST_DATABASE_URL, true);
    try {
      const applied = [];
      try {
        await migrate(owner, version => applied.push(version));
      } catch (cause) {
        const failed = initial.pending[applied.length];
        const detail = failed ? "，请从 " + failed + " 开始排查" : "，请检查角色初始化";
        throw new SetupError("副本升级失败，已完成 " + applied.length + " 条迁移" + detail, { cause });
      }
      if (applied.length !== initial.pending.length || applied.some((v, i) => v !== initial.pending[i]))
        throw new SetupError("实际迁移与预检清单不同，请保留演练库排查");
      const current = await compareOriginal(client, report, original, versions);
      const readiness = await inspectDatabase(app, release, true);
      if (!readiness.ok || !readiness.history?.current)
        throw new SetupError("升级后应用连接未通过就绪检查，请保留演练库核对授权与版本");
      return {
        ...result, release: release.source.slice(0, 12), routes: release.routes,
        previousMigrations: initial.applied, applied: applied.length, current,
        originalDataMatched: true, applicationReady: true
      };
    } finally {
      await Promise.all([owner.end(), app.end()]);
    }
  });
}

module.exports = { rehearse };

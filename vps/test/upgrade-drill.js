const assert = require("node:assert/strict");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createPool } = require("../src/db");
const { migrations } = require("../src/schema");
const { createBackup } = require("../src/backup");
const { rehearse } = require("../src/backup/upgrade");

module.exports = async function upgradeDrill(t, { env, sql, grants, address, source }) {
  const options = (name = "upgraded_test") => ({
    ...env, RESTORE_TEST_DATABASE_URL: address("drill_admin", name),
    TEST_MIGRATION_DATABASE_URL: address("erp_migration", name), TEST_DATABASE_URL: address("erp_app", name)
  });
  const release = migrations();
  const previous = release.filter(x => x.version < "20261227000000");
  let archive, oldData, id;
  await t.test("用上一版的真实迁移建立旧库，保留权限调整、旧设备和供应商", async () => {
    assert.equal(previous.at(-1).version, "20261217010000_shop_feed_visit_batch.sql");
    for (const db of ["old_test", "upgraded_test", "changed_test", "rejected_test"]) {
      sql("postgres", `
        CREATE DATABASE ${db} OWNER erp_migration;
        REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
        GRANT CONNECT ON DATABASE ${db} TO erp_app;
      `);
    }
    const owner = createPool(address("erp_migration", "old_test"));
    const client = await owner.connect();
    try {
      await client.query(`CREATE SCHEMA vps_meta;
        CREATE TABLE vps_meta.schema_migrations(
          version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
        )`);
      for (const row of previous) {
        await client.query("BEGIN");
        await client.query(row.sql);
        await client.query("INSERT INTO vps_meta.schema_migrations(version,sha256) VALUES($1,$2)", [row.version,row.sha256]);
        await client.query("COMMIT");
      }
      const roles = (await source.query("SELECT role_key,label,permissions,visible_fields FROM public.roles")).rows;
      await client.query(`INSERT INTO public.roles(role_key,label,permissions,visible_fields)
        SELECT role_key,label,permissions,visible_fields
          FROM jsonb_to_recordset($1::jsonb) r(role_key text,label text,permissions jsonb,visible_fields jsonb)`,
      [JSON.stringify(roles)]);
      await client.query("UPDATE public.roles SET permissions=permissions-'data:export', version=version+1 WHERE role_key='manager'");
      id = randomUUID();
      await client.query("INSERT INTO public.suppliers(id,name) VALUES($1,'旧版进货')", [id]);
      const user = await client.query("INSERT INTO public.users(openid) VALUES($1) RETURNING id", ["drill-" + randomUUID()]);
      await client.query(`INSERT INTO public.units(model_id,status,serial_no,condition_type,cost,retail,wholesale,agent_base,inbound_operator_id,supplier_id)
        VALUES('iphone-air','in_stock','DRILL-01','used',680.15,869,725.56,750,$1,$2)`, [user.rows[0].id, id]);
      await client.query(`INSERT INTO storage.objects(bucket_id,name,content_type,content)
        SELECT id,'original','application/octet-stream',decode('04050607','hex')
          FROM storage.buckets WHERE NOT public ORDER BY id LIMIT 1`);
    } finally { client.release(true); await owner.end(); }
    sql("old_test", grants);
    oldData = { ...env, BACKUP_DATABASE_URL: address("erp_backup", "old_test") };
    const output = await createBackup(oldData);
    archive = path.join(env.BACKUP_DIR, output.folder);
    assert.equal(output.media.files, "1");
  });

  await t.test("升级不读取业务库配置，拒绝同账号、错库、错端口、越权与无口令连接", async () => {
    const check = changes => rehearse(archive, { ...options(), ...changes });
    await assert.rejects(check({ TEST_DATABASE_URL: "", DATABASE_URL: options().TEST_DATABASE_URL }), /TEST_DATABASE_URL/);
    await assert.rejects(check({ TEST_MIGRATION_DATABASE_URL: null, MIGRATION_DATABASE_URL: options().TEST_MIGRATION_DATABASE_URL }),
      /TEST_MIGRATION_DATABASE_URL/);
    await assert.rejects(check({ TEST_DATABASE_URL: options("old_test").TEST_DATABASE_URL }), /同一实例/);
    await assert.rejects(check({ TEST_DATABASE_URL: options().TEST_DATABASE_URL.replace(/:\d+\//, ":1/") }), /同一实例/);
    await assert.rejects(check({ TEST_DATABASE_URL: options().TEST_MIGRATION_DATABASE_URL }), /独立账号/);
    await assert.rejects(check({ TEST_DATABASE_URL: address("erp_backup", "upgraded_test") }), /预检失败/);
    await assert.rejects(check({ TEST_MIGRATION_DATABASE_URL: address("erp_backup", "upgraded_test") }), /预检失败/);
    await assert.rejects(check({ TEST_DATABASE_URL: options().TEST_DATABASE_URL.replace(/:[^:@/]+@/, "@") }), /独立账号/);
    await assert.rejects(rehearse(archive, options("old_test")), /来源不同名/);
  });

  await t.test("加密归档恢复后增量升级，原列投影、授权、附件和应用就绪一致", async () => {
    const result = await rehearse(archive, options());
    assert.ok(result.ok && result.originalDataMatched && result.matched && result.restored && result.applicationReady);
    assert.ok(result.current.tables > result.tables);
    assert.equal(result.previousMigrations, previous.length);
    assert.equal(result.applied, release.length - previous.length);
    assert.equal(result.current.migrations, release.length);
    const read = async (db, query) => {
      const owner = createPool(address("erp_migration", db));
      try { return (await owner.query(query, query.includes("$1") ? [id] : [])).rows; }
      finally { await owner.end(); }
    };
    const details = `SELECT u.cost, u.wholesale, s.name, r.permissions?'data:export' AS allowed, r.version
      FROM units u JOIN suppliers s ON u.supplier_id=s.id CROSS JOIN roles r
      WHERE r.role_key='manager' AND s.id=$1`;
    const original = await read("old_test", details);
    assert.equal(original.length, 1);
    assert.equal(original[0].allowed, false);
    assert.deepEqual(await read("upgraded_test", details), original);
    assert.deepEqual(await read("upgraded_test", "SELECT revision FROM suppliers WHERE id=$1"), [{ revision: "1" }]);
    assert.deepEqual(await read("old_test", "SELECT count(*)::int AS n FROM vps_meta.schema_migrations"), [{ n: previous.length }]);
    await assert.rejects(rehearse(archive, options()), /空白演练库/);
  });

  await t.test("原库缺少一个角色，升级自动补行时与原快照存在差异，不能报成功", async () => {
    sql("old_test", "DELETE FROM roles WHERE role_key='manager'");
    const changed = await createBackup(oldData);
    await assert.rejects(rehearse(path.join(env.BACKUP_DIR, changed.folder), options("changed_test")), /行数或内容.*roles/);
    const owner = createPool(address("erp_migration", "changed_test"));
    try {
      const roles = await owner.query("SELECT role_key FROM roles WHERE role_key='manager'");
      assert.equal(roles.rowCount, 1, "保留升级后的副本，便于核对差异");
    } finally { await owner.end(); }
  });

  await t.test("已执行的脚本摘要与本版不符，恢复后停在原版本，不继续迁移", async () => {
    sql("old_test", "UPDATE vps_meta.schema_migrations SET sha256=repeat('0',64) WHERE version=(SELECT max(version) FROM vps_meta.schema_migrations)");
    const archive = await createBackup(oldData);
    await assert.rejects(rehearse(path.join(env.BACKUP_DIR, archive.folder), options("rejected_test")), /不兼容/);
    const owner = createPool(address("erp_migration", "rejected_test"));
    try {
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM vps_meta.schema_migrations")).rows[0].count, previous.length);
    } finally { await owner.end(); }
  });
};

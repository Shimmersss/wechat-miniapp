// npm run test:recovery。只使用此进程创建的临时 PostgreSQL 实例和随机口令。
// 所有连接显式指定新实例的回环端口，不读取 .env 或外部数据库 URL。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const { isolatedPostgres } = require("./isolated-postgres");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { Client } = require("pg");
const { createPool } = require("../src/db");
const { migrate } = require("../src/migrate");
const { migrations, schemaDigest } = require("../src/schema");
const { inspectDatabase } = require("../src/readiness");
const { createBackup, verifyBackup } = require("../src/backup");
const { connection, inventory } = require("../src/backup/database");
const { targets, preflight } = require("../src/backup/test-targets");

const random = () => randomBytes(32).toString("hex");
test("完整恢复演练", { timeout: 180000 }, async t => {
  const { address, dir, credentials, sql, close, scripts } = await isolatedPostgres();
  const user = "drill_admin";
  const env = {
    BACKUP_DATABASE_URL: address("erp_backup", "source_test"),
    RESTORE_TEST_DATABASE_URL: address(user, "mirror_test"),
    BACKUP_PASSPHRASE: random(), BACKUP_MANIFEST_KEY: random(), BACKUP_DIR: path.join(dir, "backup")
  };
  const clients = [];
  const admin = async () => {
    const client = new Client({ connectionString: address(user, "source_test"), ssl: false });
    await client.connect();
    clients.push(client);
    return client;
  };
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.end()));
    close();
  });
  sql("postgres", `
    CREATE DATABASE mirror_test OWNER erp_migration;
    REVOKE ALL ON DATABASE mirror_test FROM PUBLIC;
    GRANT CONNECT ON DATABASE mirror_test TO erp_app;
  `);
  const owner = createPool(address("erp_migration", "source_test"));
  try { await migrate(owner); } finally { await owner.end(); }
  const grants = scripts("grant-backup.sql");
  sql("source_test", grants);
  sql("source_test", grants);
  sql("source_test", "ALTER ROLE erp_backup PASSWORD '" + credentials.erp_backup + "';");
  const source = await admin(), monitor = await admin();
  const bytes = randomBytes(5 * 1024 * 1024);
  const addFile = (name, payload) => source.query(`
    INSERT INTO storage.objects(bucket_id,name,content_type,content)
      SELECT id,$1,'application/octet-stream',$2 FROM storage.buckets WHERE NOT public ORDER BY id LIMIT 1
  `, [name, payload]);

  let archive;
  await t.test("独立只读账号与快照，备份进行中提交的附件留在下次备份", async () => {
    await assert.rejects(createBackup({ ...env, BACKUP_DATABASE_URL: address("erp_app", "source_test") }), /备份账号/);
    await assert.rejects(createBackup({ ...env, BACKUP_DATABASE_URL: address(user, "source_test") }), /备份账号/);
    assert.equal((await addFile("first", bytes)).rowCount, 1);
    await source.query("BEGIN");
    await source.query("LOCK TABLE storage.objects IN ACCESS EXCLUSIVE MODE");
    const job = createBackup(env);
    job.catch(() => {});
    try {
      const deadline = Date.now() + 10000;
      for (;;) {
        const { rows: [status] } = await monitor.query(`
          SELECT EXISTS(SELECT FROM pg_stat_activity WHERE application_name='erp-backup'
            AND wait_event_type='Lock' AND datname=current_database()) AS waiting
        `);
        if (status.waiting) break;
        assert.ok(Date.now() < deadline, "没有观察到备份对附件表的锁等待");
        await delay(20);
      }
      await addFile("late", randomBytes(127));
      await source.query("COMMIT");
    } finally {
      await source.query("ROLLBACK");
    }
    const result = await job;
    archive = path.join(env.BACKUP_DIR, result.folder);
    assert.equal(result.media.files, "1");
    assert.equal(result.media.bytes, String(bytes.length));
    assert.equal((await source.query("SELECT count(*) AS n FROM storage.objects")).rows[0].n, "2");
    assert.equal((await fs.stat(path.join(archive, "database.dump.gpg"))).mode & 0o077, 0);
    assert.deepEqual((await fs.readdir(archive)).sort(), ["database.dump.gpg", "manifest.json"]);
    assert.ok((await verifyBackup(archive, false, env)).ok);
  });

  await t.test("错误密钥、清单改动、同长度密文损坏及不安全目标在写入前被拒绝", async () => {
    assert.throws(() => connection(address(user, "source_test").replace(/source_test$/, "erp"), true), /_test/);
    assert.throws(() => connection(address(user, "mirror_test") + "?database=erp", true));
    const verify = options => verifyBackup(archive, true, { ...env, ...options });
    await assert.rejects(verify({ BACKUP_MANIFEST_KEY: random() }), /清单/);
    await assert.rejects(verify({ BACKUP_PASSPHRASE: random() }));
    await assert.rejects(verify({ RESTORE_TEST_DATABASE_URL: address(user, "source_test") }), /来源不同名/);
    await assert.rejects(verify({ RESTORE_TEST_DATABASE_URL: address("erp_app", "mirror_test") }), /管理员/);
    const copy = path.join(dir, "changed");
    await fs.cp(archive, copy, { recursive: true });
    const info = path.join(copy, "manifest.json");
    const doc = JSON.parse(await fs.readFile(info, "utf8"));
    doc.record.report.tables[0].count++;
    await fs.writeFile(info, JSON.stringify(doc));
    await assert.rejects(verifyBackup(copy, true, env), /清单/);
    await fs.copyFile(path.join(archive, "manifest.json"), info);
    const file = await fs.open(path.join(copy, "database.dump.gpg"), "r+");
    const byte = Buffer.alloc(1);
    try {
      await file.read(byte, 0, 1, 4096);
      byte[0] ^= 1;
      await file.write(byte, 0, 1, 4096);
    } finally { await file.close(); }
    await assert.rejects(verifyBackup(copy, true, env), /摘要/);
  });

  await t.test("恢复后应用授权、迁移摘要、附件字节一致，不能覆盖已有库", async () => {
    const result = await verifyBackup(archive, true, env);
    assert.ok(result.matched && result.restored);
    const app = createPool(address("erp_app", "mirror_test"), true);
    try {
      const entries = migrations();
      const readiness = await inspectDatabase(app, { migrations: entries.length, schema: schemaDigest(entries) });
      assert.ok(readiness.ok);
      const { rows } = await app.query("SELECT name,content FROM storage.objects");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].name, "first");
      assert.ok(rows[0].content.equals(bytes));
      await assert.rejects(app.query("DELETE FROM public.audit_logs"), { code: "42501" });
    } finally { await app.end(); }
    await assert.rejects(verifyBackup(archive, true, env), /空白演练库/);
  });
  await t.test("业务测试不能重用已恢复的副本。拒绝前后迁移、表内容和附件摘要完全一致", async () => {
    const test = {
      TEST_MIGRATION_DATABASE_URL: address("erp_migration","mirror_test"), TEST_DATABASE_URL: address("erp_app","mirror_test")
    };
    const view = async () => {
      const client = new Client({ connectionString:address(user,"mirror_test"), ssl:false });
      await client.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        return await inventory(client);
      } finally { await client.end(); }
    };
    const original = await view();
    await preflight(targets(test));
    const pool = createPool(test.TEST_MIGRATION_DATABASE_URL);
    try {
      await assert.rejects(migrate(pool, undefined, { blankOnly:true }), /空白演练库/);
    } finally { await pool.end(); }
    assert.deepEqual(await view(), original);
  });

  await t.test("业务测试写入前逐一拒绝错位账号、活动连接、其他命名空间和已有表", async () => {
    sql("postgres", `
      CREATE DATABASE guarded_test OWNER erp_migration;
      REVOKE ALL ON DATABASE guarded_test FROM PUBLIC;
      GRANT CONNECT ON DATABASE guarded_test TO erp_app;
    `);
    const app = address("erp_app","guarded_test"), owner = address("erp_migration","guarded_test");
    const check = async (a=app,b=owner) => {
      await preflight(targets({TEST_DATABASE_URL:a, TEST_MIGRATION_DATABASE_URL:b}));
      const pool = createPool(b);
      try { await migrate(pool, undefined, { blankOnly:true }); }
      finally { await pool.end(); }
    };
    const untouched = () => assert.equal(sql("guarded_test",
      "SELECT to_regnamespace('vps_meta') IS NULL AND to_regclass('public.units') IS NULL;").trim(),"t");
    await assert.rejects(check(owner,app),/预检失败/);
    await assert.rejects(check(address(user,"guarded_test")),/预检失败/);
    untouched();
    const client = new Client({ connectionString:app, ssl:false });
    await client.connect();
    try {
      await assert.rejects(check(), /空白演练库/);
      await client.query("SELECT pg_advisory_lock(hashtext('erp-vps-schema'))");
      await assert.rejects(check(), /迁移或备份占用/);
    } finally { await client.end(); }
    untouched();
    sql("guarded_test", "CREATE SCHEMA upstream;");
    await assert.rejects(check(),/空白演练库/);
    untouched();
    sql("guarded_test", "DROP SCHEMA upstream; CREATE TABLE public.records(k integer); INSERT INTO public.records VALUES(37);");
    await assert.rejects(check(),/空白演练库/);
    untouched();
    assert.equal(sql("guarded_test","TABLE public.records;").trim(), "37");
  });
  await require("./upgrade-drill")(t, { env, sql, grants, address, source });
});

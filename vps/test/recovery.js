// npm run test:recovery。只使用此进程创建的临时 PostgreSQL 实例和随机口令。
// 所有连接显式指定新实例的回环端口，不读取 .env 或外部数据库 URL。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs/promises");
const { execFileSync } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { Client } = require("pg");
const { createPool } = require("../src/db");
const { migrate } = require("../src/migrate");
const { migrations, schemaDigest } = require("../src/schema");
const { inspectDatabase } = require("../src/readiness");
const { createBackup, verifyBackup } = require("../src/backup");
const { connection } = require("../src/backup/database");

const random = () => randomBytes(32).toString("hex");
async function freePort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.on("error", reject);
    socket.listen(0, "127.0.0.1", resolve);
  });
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

test("完整恢复演练", { timeout: 180000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "erp-drill-"));
  const data = path.join(dir, "data");
  const password = path.join(dir, "password");
  const port = await freePort();
  const user = "drill_admin";
  const credentials = { [user]: random(), erp_app: random(), erp_migration: random(), erp_backup: random() };
  const address = (role, database) => "postgresql://" + role + ":" + credentials[role] + "@127.0.0.1:" + port + "/" + database;
  const env = {
    BACKUP_DATABASE_URL: address("erp_backup", "source_test"),
    RESTORE_TEST_DATABASE_URL: address(user, "mirror_test"),
    BACKUP_PASSPHRASE: random(), BACKUP_MANIFEST_KEY: random(), BACKUP_DIR: path.join(dir, "backup")
  };
  const command = (tool, args, input) => execFileSync(tool, args, {
    input, stdio: ["pipe", "pipe", "pipe"], timeout: 30000,
    env: { PATH: process.env.PATH, HOME: dir, LC_ALL: "C", PGHOST: "127.0.0.1", PGPORT: String(port),
      PGUSER: user, PGPASSWORD: credentials[user], PGSSLMODE: "disable", PGDATABASE: "postgres" }
  });
  const sql = (database, input) => command("psql", ["-Xq", "-v", "ON_ERROR_STOP=1", "-w", "-d", database], input);
  let running = false;
  const clients = [];
  const admin = async () => {
    const client = new Client({ connectionString: address(user, "source_test"), ssl: false });
    await client.connect();
    clients.push(client);
    return client;
  };
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.end()));
    if (running || await fs.stat(path.join(data, "postmaster.pid")).then(() => true, () => false))
      command("pg_ctl", ["-D", data, "-w", "-m", "fast", "stop"]);
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.writeFile(password, credentials[user] + "\n", { mode: 0o600 });
  command("initdb", ["-D", data, "--auth=scram-sha-256", "--encoding=UTF8", "--username=" + user, "--pwfile=" + password]);
  await fs.unlink(password);
  command("pg_ctl", ["-D", data, "-l", path.join(dir, "postgres.log"), "-w", "-o",
    "-h 127.0.0.1 -p " + port + " -c unix_socket_directories='' -c log_min_error_statement=panic", "start"]);
  running = true;
  const scripts = async name => fs.readFile(path.join(__dirname, "../sql", name), "utf8");
  sql("postgres", (await scripts("init-roles.sql")).replace(/\berp\b/g, "source_test"));
  sql("postgres", `
    ALTER ROLE erp_migration PASSWORD '${credentials.erp_migration}';
    ALTER ROLE erp_app PASSWORD '${credentials.erp_app}';
    CREATE DATABASE mirror_test OWNER erp_migration;
    REVOKE ALL ON DATABASE mirror_test FROM PUBLIC;
    GRANT CONNECT ON DATABASE mirror_test TO erp_app;
  `);
  const owner = createPool(address("erp_migration", "source_test"));
  try { await migrate(owner); } finally { await owner.end(); }
  const grants = await scripts("grant-backup.sql");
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
    assert.throws(() => connection(address(user, "erp"), true), /_test/);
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
  await require("./upgrade-drill")(t, { env, sql, grants, address, source });
});

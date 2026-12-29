const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { migrate, readStatus, checkOwner } = require("../src/migrate");
const { inspectDatabase, requireReady } = require("../src/readiness");
const { createApp } = require("../src/app");
const { verifyRelease } = require("../src/release");

module.exports = async function readinessTests(t, { owner, pool, app, storage }) {
  const release = verifyRelease();
  await t.test("启动核验检查真实应用授权和摘要，迁移锁只影响就绪探测", async () => {
    assert.ok((await readStatus(owner)).current);
    const report = await inspectDatabase(pool, release, true);
    assert.ok(report.ok);
    assert.equal(report.history.total, release.migrations);
    await assert.rejects(checkOwner(pool), /数据库所有者/);
    await assert.rejects(pool.query("SELECT * FROM vps_meta.schema_migrations"), { code: "42501" });
    const { rows: [grants] } = await owner.query(`
      SELECT has_function_privilege('anon','public.vps_schema_status(boolean)','EXECUTE') AS anon,
             has_function_privilege('authenticated','public.vps_schema_status(boolean)','EXECUTE') AS authenticated
    `);
    assert.deepEqual(grants, { anon: false, authenticated: false });
    const client = await owner.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('erp-vps-schema'))");
      assert.equal((await app.inject("/live")).statusCode, 200);
      const health = await app.inject("/health");
      assert.equal(health.statusCode, 503);
      assert.equal(health.headers["retry-after"], "3");
      assert.equal(health.json().data, null);
      assert.ok(!health.body.includes("schema"));
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    assert.equal((await app.inject("/health")).statusCode, 200);
  });

  await t.test("审计日志越权或媒体授权不足时，启动、就绪和 doctor 均拒绝放行，恢复授权后重新就绪", async () => {
    // 仅在本轮从空库完成迁移的 _test 库修改两个对象。撤权前确认该权限由当前所有者直接授予。
    const permissions = async () => (await owner.query(`
      SELECT right(current_database(), 5) = '_test' AND logs.relowner = owner.oid AND objects.relowner = owner.oid AS isolated,
             service.rolsuper AS admin,
             has_any_column_privilege(service.oid, logs.oid, 'UPDATE') AS edit,
             has_table_privilege(service.oid, objects.oid, 'DELETE') AS remove,
             EXISTS (SELECT FROM aclexplode(objects.relacl) acl WHERE acl.grantee = service.oid
                     AND acl.grantor = owner.oid AND acl.privilege_type = 'DELETE' AND NOT acl.is_grantable) AS direct
        FROM pg_roles service, pg_roles owner, pg_class logs, pg_class objects
       WHERE service.rolname = 'service_role' AND owner.rolname = current_user
         AND logs.oid = 'public.audit_logs'::regclass AND objects.oid = 'storage.objects'::regclass
    `)).rows[0];
    const initial = await permissions();
    assert.deepEqual(initial, { isolated: true, admin: false, edit: false, remove: true, direct: true });
    const doctor = () => spawnSync(process.execPath, [path.join(__dirname, "../src/doctor.js")], {
      env: {
        NODE_ENV: "test", DATABASE_URL: process.env.TEST_DATABASE_URL, PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN,
        MEDIA_SIGNING_KEY: process.env.MEDIA_SIGNING_KEY, ANALYTICS_HASH_KEY: process.env.ANALYTICS_HASH_KEY,
        MAINTENANCE_KEY: process.env.MAINTENANCE_KEY
      }, timeout: 10000, encoding: "utf8"
    });
    for (const [change, restore, expected] of [
      ["GRANT UPDATE ON public.audit_logs TO service_role", "REVOKE UPDATE ON public.audit_logs FROM service_role", /审计日志/],
      ["GRANT UPDATE(reason) ON public.audit_logs TO service_role", "REVOKE UPDATE(reason) ON public.audit_logs FROM service_role", /审计日志/],
      ["REVOKE DELETE ON storage.objects FROM service_role", "GRANT DELETE ON storage.objects TO service_role", /媒体存储/]
    ]) {
      await owner.query(change);
      try {
        await assert.rejects(requireReady(pool, release), expected);
        const report = await inspectDatabase(pool, release, true);
        assert.equal(report.ok, false);
        assert.equal(report.history.current, true);
        assert.match(report.problems[0], expected);
        const health = await app.inject("/api/v1/health");
        assert.equal(health.statusCode, 503);
        assert.doesNotMatch(health.body, /审计|媒体|service_role|storage/);
        assert.equal((await app.inject("/live")).statusCode, 200);
        const cli = doctor();
        assert.equal(cli.status, 1);
        assert.ok(!(cli.stdout + cli.stderr).includes(process.env.TEST_DATABASE_URL));
        assert.deepEqual(JSON.parse(cli.stdout).problems, report.problems);
      } finally {
        await owner.query(restore);
      }
      assert.deepEqual(await permissions(), initial);
      assert.equal((await app.inject("/health")).statusCode, 200);
    }
    assert.equal(doctor().status, 0);
  });

  await t.test("数据库有当前版本不认识的迁移时阻止更新、启动和对外就绪", async () => {
    const version = "99991231235959_test_" + randomUUID().replaceAll("-", "") + ".sql";
    await owner.query("INSERT INTO vps_meta.schema_migrations(version,sha256) VALUES($1,repeat('a',64))", [version]);
    try {
      const status = await readStatus(owner);
      assert.deepEqual(status.unknown, [version]);
      await assert.rejects(migrate(owner), /未知版本/);
      assert.equal((await app.inject("/api/v1/health")).statusCode, 503);
      const cli = spawnSync(process.execPath, [path.join(__dirname, "../src/index.js")], {
        env: { ...process.env, PORT: "31998" }, timeout: 5000, encoding: "utf8"
      });
      assert.equal(cli.status, 1);
      assert.match(cli.stderr, /迁移记录不一致/);
      assert.ok(!cli.stderr.includes(version));
      assert.ok(!cli.stderr.includes(process.env.DATABASE_URL));
    } finally {
      await owner.query("DELETE FROM vps_meta.schema_migrations WHERE version=$1", [version]);
    }
    assert.equal((await app.inject("/api/v1/health")).statusCode, 200);
    const mismatch = await inspectDatabase(pool, { ...release, schema: "stale" });
    assert.equal(mismatch.ok, false);
  });

  await t.test("排查日志只记录路由模板、状态、耗时和服务端请求编号", async () => {
    let data = "";
    const logged = await createApp({ pool, storage, logger: { stream: { write: line => { data += line; } } } });
    const marker = randomUUID();
    const ids = new Set();
    try {
      for (const url of ["/media/" + marker, "/api/v1/shop/home?keyword=" + marker, "/missing/" + marker]) {
        const response = await logged.inject({ url, headers: { "x-request-id": marker, "request-id": marker, authorization: "Bearer " + marker } });
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal(response.headers["x-content-type-options"], "nosniff");
        const id = response.headers["x-request-id"];
        assert.notEqual(id, marker);
        assert.ok(id && data.includes(id));
        ids.add(id);
      }
      assert.equal(ids.size, 3);
      assert.ok(data.includes("/media/:token"));
      assert.ok(data.includes("elapsedMs"));
      assert.ok(!data.includes(marker));
    } finally {
      await logged.close();
    }
  });
};

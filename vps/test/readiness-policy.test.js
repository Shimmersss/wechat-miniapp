const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { inspectDatabase, requireReady } = require("../src/readiness");
const { migrations, schemaDigest } = require("../src/schema");
const { publicProblem } = require("../src/config");

// 实际 PostgreSQL 权限与迁移锁由 integration.test.js 核实。这里另测异常返回、丢失明细及驱动报错。
const history = migrations().map(({ version, sha256 }) => ({ version, sha256 }));
const schema = { count: history.length, digest: schemaDigest(history), history };
const release = { migrations: schema.count, schema: schema.digest };
const status = { idle: true, access: true, audit: true, media: true, writable: true, initialized: true, schema };
const result = fields => ({ query: async () => ({ rows: [{ ...status, ...fields }] }) });

test("启动、就绪和预检一致拒绝迁移占用、授权不完整和数据库只读", async () => {
  for (const [key, issue] of Object.entries({
    idle: /正在迁移/, access: /应用账号授权/, audit: /审计日志/, media: /媒体存储/,
    writable: /只读/, initialized: /员工角色/
  })) {
    const pool = result({ [key]: false });
    const detailed = await inspectDatabase(pool, release, true);
    assert.equal(detailed.ok, false);
    assert.equal(detailed.problems.length, 1);
    assert.match(detailed.problems[0], issue);
    await assert.rejects(requireReady(pool, release), { message: detailed.problems[0] });
  }
  await assert.rejects(requireReady(result({ access: "false" }), release), /应用账号授权/);
  await assert.rejects(inspectDatabase({ query: () => ({ rows: [] }) }, release), /登录身份/);
});

test("就绪用摘要，发布预检还要核实完整且无重复的迁移明细", async () => {
  const good = await inspectDatabase(result(), release, true);
  assert.equal(good.ok, true);
  assert.equal(good.history.current, true);
  const summary = result({ schema: { ...schema, history: null } });
  await requireReady(summary, release);
  const marker = randomBytes(32).toString("hex");
  const modified = [{ ...history[0], sha256: marker }, ...history.slice(1)];
  for (const entries of [null, {}, [null], [{ version: marker }], history.slice(1), modified, [...history, history[0]]]) {
    const report = await inspectDatabase(result({ schema: { ...schema, history: entries } }), release, true);
    assert.equal(report.ok, false);
    assert.match(report.problems.join(" "), /迁移明细/);
    assert.equal(JSON.stringify(report).includes(marker), false);
  }
  const other = { ...release, schema: schemaDigest(modified) };
  const report = await inspectDatabase(result({ schema: { ...schema, digest: other.schema, history: modified } }), other, true);
  assert.equal(report.ok, false);
  assert.deepEqual(report.history.modified, [history[0].version]);
  assert.match(report.problems[0], /迁移记录不一致/);
});

test("数据库异常给出同一处理建议，驱动原文不进入公开提示", async () => {
  const marker = randomBytes(32).toString("hex");
  for (const [code, issue] of Object.entries({
    "42883": /migrate:status/, "42501": /service_role/, "28P01": /登录失败/, "3D000": /目标库/,
    "53300": /连接数/, ECONNREFUSED: /监听地址/, UNKNOWN: /初始化失败/
  })) {
    const pool = { query() { throw Object.assign(Error(marker), { code }); } };
    const check = error => {
      const message = publicProblem(error);
      assert.match(message, issue);
      assert.equal(message.includes(marker), false);
      return true;
    };
    await assert.rejects(requireReady(pool, release), check);
    await assert.rejects(inspectDatabase(pool, release, true), check);
  }
});

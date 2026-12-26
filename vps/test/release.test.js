const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { build, publish } = require("../src/build");
const { verifyRelease, outputDigest } = require("../src/release");
const { compareHistory, schemaDigest } = require("../src/schema");
const { settings, databaseUrl, publicProblem } = require("../src/config");

const fixture = () => ({
  DATABASE_URL: "postgresql://app@127.0.0.1/isolated_test",
  MEDIA_SIGNING_KEY: randomBytes(32).toString("hex"),
  ANALYTICS_HASH_KEY: randomBytes(32).toString("hex"),
  MAINTENANCE_KEY: randomBytes(32).toString("hex"),
  PUBLIC_ORIGIN: "http://127.0.0.1:3109"
});
const temp = t => {
  const directory = fs.mkdtempSync(path.resolve(__dirname, "../.runtime-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};

test("VPS 配置只监听回环地址，各密钥独立，诊断不输出连接凭据", () => {
  const valid = fixture();
  assert.equal(settings(valid).port, 3000);
  assert.equal(settings(valid).warnings.length, 1);
  assert.equal(settings({ ...valid, NODE_ENV: "production", PUBLIC_ORIGIN: "https://shop.example" }).production, true);
  for (const update of [
    { HOST: "0.0.0.0" }, { NODE_ENV: "production" }, { TLS_KEY_FILE: "key" },
    { PUBLIC_ORIGIN: "https://shop.example/path" }, { PUBLIC_ORIGIN: "https://account@shop.example" },
    { PUBLIC_ORIGIN: "http://shop.example" }, { TLS_KEY_FILE: "a", TLS_CERT_FILE: "b" },
    { MEDIA_SIGNING_KEY: "short" }, { ANALYTICS_HASH_KEY: valid.MAINTENANCE_KEY },
    { SESSION_HOURS: "1e3" }, { PORT: "65536" }, { PG_POOL_MAX: "0" }, { WX_CODE_CHECK_PATH: "0" },
    { WX_APP_SECRET: "incomplete" }, { AGENT_LOCK_MINUTES: "3" }, { SHARE_HOURS: "0" }
  ]) assert.throws(() => settings({ ...valid, ...update }));
  for (const query of ["?host=not-local", "?database=other", "?user=owner", "?options=override", "#other"]) {
    assert.throws(() => databaseUrl(valid.DATABASE_URL + query));
  }
  const secret = randomBytes(32).toString("hex");
  assert.ok(!publicProblem(Error(secret)).includes(secret));
  assert.throws(() => databaseUrl("invalid-" + secret), error => !error.message.includes(secret));
});

test("迁移清单按目录核实缺口，不能跳过内容变更或未知版本", () => {
  const entries = ["storage", "shared", "vps", "shared"].map((lane, i) => ({ lane, version: String(i), sha256: "x" + i }));
  const partial = compareHistory(entries, [entries[0], entries[1], entries[3]]);
  assert.ok(partial.compatible);
  assert.deepEqual(partial.pending, ["2"]);
  const drift = compareHistory(entries, [entries[0], { ...entries[3], sha256: "other" }, { version: "5" }]);
  assert.equal(drift.compatible, false);
  assert.deepEqual(drift.modified, ["3"]);
  assert.deepEqual(drift.unknown, ["5"]);
  assert.deepEqual(drift.gaps, ["1"]);
  assert.equal(schemaDigest(entries), schemaDigest([...entries].reverse()));
  assert.notEqual(schemaDigest(entries), schemaDigest(entries.slice(1)));
});

test("构建前置校验失败、并行构建与切换失败均保留上次可用目录", t => {
  const directory = temp(t);
  const target = path.join(directory, "target");
  fs.mkdirSync(target);
  const marker = path.join(target, "original");
  fs.writeFileSync(marker, "keep");
  assert.throws(() => build(target, staging => {
    fs.writeFileSync(path.join(staging, "partial"), "failed");
    assert.throws(() => build(target), /已有构建/);
    throw Error("候选版本无效");
  }), /候选版本无效/);
  assert.equal(fs.readFileSync(marker, "utf8"), "keep");
  assert.throws(() => publish(path.join(directory, "missing"), target), { code: "ENOENT" });
  assert.equal(fs.readFileSync(marker, "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(directory), ["target"]);
});

test("实际构建可复现，手改文件或替换共享目录后拒绝启动", t => {
  const target = path.join(temp(t), "candidate");
  const info = build(target);
  assert.deepEqual(info, verifyRelease(target));
  const first = outputDigest(target);
  assert.deepEqual(build(target), info);
  assert.equal(outputDigest(target), first);
  const file = path.join(target, "agent/index.js");
  const original = fs.readFileSync(file);
  fs.appendFileSync(file, "\n// changed\n");
  assert.throws(() => verifyRelease(target), /过期或被改动/);
  fs.writeFileSync(file, original);
  const link = path.join(target, "shop/shared");
  fs.unlinkSync(link);
  fs.symlinkSync("../agent", link, "dir");
  assert.throws(() => verifyRelease(target), /过期或被改动/);
});

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { build, publish } = require("../src/build");
const { root, sourceInfo, verifyRelease, outputDigest } = require("../src/release");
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

test("独立源码副本的路由核对器、请求入口、API 和备份工具变动都会使旧构建失效", t => {
  const directory = temp(t);
  const target = path.join(directory, "target");
  const release = build(target);
  // 只复制清单实际读取的公开文件，不扫描或修改工作区里的本地配置。
  const read = t.mock.method(fs, "readFileSync");
  sourceInfo();
  read.mock.restore();
  const snapshot = path.join(directory, "checkout");
  for (const file of new Set(read.mock.calls.map(call => call.arguments[0]))) {
    const rel = path.relative(root, file);
    assert.match(rel, /^(vps|cloudfunctions|cloudbase|scripts|miniprogram|design-demos)\/.+\.(js|sql|json|png)$/);
    assert.doesNotMatch(rel, /(^|\/)\.|\.local\.js$/);
    const dest = path.join(snapshot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest);
  }
  const mirror = require(path.join(snapshot, "vps/src/release"));
  assert.deepEqual(mirror.verifyRelease(target), release);
  for (const name of ["scripts/audit-cloud-coverage.js", "miniprogram/api/index.js", "miniprogram/api/modules/shop.js",
    "miniprogram/utils/request.js", "vps/src/backup/upgrade.js"]) {
    const file = path.join(snapshot, name);
    const bytes = fs.readFileSync(file);
    fs.appendFileSync(file, "\n// changed\n");
    assert.throws(() => mirror.verifyRelease(target), /源码.*run build/);
    fs.writeFileSync(file, bytes);
  }
  fs.writeFileSync(path.join(snapshot, "miniprogram/api/modules/private.local.js"), "");
  assert.throws(() => mirror.verifyRelease(target), /本机配置/);
});

const copy = (from, to) => fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });

test("未知旧文件、失效软链接与无法核实的上版目录都保留原状", t => {
  const directory = temp(t);
  const target = path.join(directory, "target"), candidate = path.join(directory, "candidate");
  const previous = target + "-previous";
  const release = build(candidate);
  fs.symlinkSync("./missing", target, "dir");
  assert.throws(() => publish(candidate, target), /保留原文件/);
  assert.equal(fs.readlinkSync(target), "./missing");
  fs.unlinkSync(target);
  copy(candidate, target);
  const marker = "shared/untracked.js";
  fs.writeFileSync(path.join(target, marker), "keep");
  assert.throws(() => publish(candidate, target), /保留原文件/);
  assert.equal(fs.readFileSync(path.join(target, marker), "utf8"), "keep");
  fs.renameSync(target, previous);
  assert.throws(() => build(target), /保留原文件/);
  assert.equal(fs.readFileSync(path.join(previous, marker), "utf8"), "keep");
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(verifyRelease(candidate), release);
});

test("候选目录在改名间隙消失，回滚时恢复核验过的旧版", t => {
  const directory = temp(t);
  const target = path.join(directory, "target"), candidate = path.join(directory, "candidate");
  const release = build(target);
  copy(target, candidate);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (from === target) rename(candidate, path.join(directory, "moved"));
  });
  assert.throws(() => publish(candidate, target), { code: "ENOENT" });
  assert.deepEqual(verifyRelease(target), release);
  assert.deepEqual(fs.readdirSync(directory).sort(), ["moved", "target"]);
});

test("进程在两次改名之间退出，确认旧锁解除后先恢复原版，再准备新候选", t => {
  const directory = temp(t);
  const target = path.join(directory, "target");
  const release = build(target);
  const result = spawnSync(process.execPath, ["-e", `
    const fs = require("node:fs");
    const target = process.argv[1];
    if (!target || !target.endsWith("/target")) process.exit(2);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (from === target && to === target + "-previous") process.exit(86);
    };
    require("./src/build").build(target);
  `, target], { cwd: path.resolve(__dirname, ".."), timeout: 20000,
    env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory } });
  assert.equal(result.status, 86);
  assert.equal(fs.existsSync(target), false);
  assert.throws(() => build(target), /已有构建/);
  assert.deepEqual(verifyRelease(target + "-previous"), release);
  const orphan = fs.readdirSync(directory).find(name => name.startsWith("target-stage-"));
  assert.ok(orphan);
  fs.rmdirSync(target + "-build-lock");
  assert.throws(() => build(target, () => {
    assert.deepEqual(verifyRelease(target), release);
    throw Error("新候选仍未通过");
  }), /新候选仍未通过/);
  assert.deepEqual(verifyRelease(target), release);
  assert.deepEqual(fs.readdirSync(directory).sort(), ["target", orphan]);
});

test("成功切换后旧目录出现未知文件时中止清理，并准确报告切换结果", t => {
  const directory = temp(t);
  const target = path.join(directory, "target"), previous = target + "-previous";
  const release = build(target);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === target) fs.writeFileSync(path.join(previous, "other"), "keep");
  });
  assert.throws(() => build(target, staging => copy(target, staging)), /新版本已切换.*清理未完成/);
  assert.deepEqual(verifyRelease(target), release);
  assert.throws(() => build(target), /同时存在/);
  assert.equal(fs.readFileSync(path.join(previous, "other"), "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(directory).sort(), ["target", "target-previous"]);
});

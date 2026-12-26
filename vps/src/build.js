const fs = require("node:fs");
const path = require("node:path");
const { syncShared } = require("../../scripts/sync-cloudfunctions");
const { discover } = require("../../scripts/audit-cloud-coverage");
const modules = require("./modules");
const {
  runtimePath, cloudPath, excluded, manifest, jsFiles, sourceInfo, outputDigest, routesFrom, verifyRelease
} = require("./release");

function prepare(staging) {
  const input = sourceInfo();
  const platform = path.join(__dirname, "platform");
  const shared = path.join(staging, "shared");
  syncShared(shared, { exclude: excluded });
  for (const file of ["gateway.js", "storage-provider.js"])
    fs.copyFileSync(path.join(platform, file), path.join(shared, file));
  fs.writeFileSync(path.join(shared, "startup-timing.js"), "module.exports = (routes) => routes;\n");
  for (const name of modules) {
    const dir = path.join(staging, name);
    fs.mkdirSync(dir);
    if (name === "auth") {
      fs.copyFileSync(path.join(platform, "auth.js"), path.join(dir, "index.js"));
    } else {
      for (const file of jsFiles(path.join(cloudPath, name))) fs.copyFileSync(file, path.join(dir, path.basename(file)));
    }
    fs.symlinkSync("../shared", path.join(dir, "shared"), "dir");
  }
  const routes = routesFrom(staging);
  const cwd = process.cwd();
  let report;
  try { report = discover("vps"); } finally { process.chdir(cwd); }
  if (report.summary.missing || report.summary.unknownPages || report.routes.length !== routes.size ||
      report.routes.some(row => routes.get(row.method + " " + row.path)?.name !== row.fn))
    throw Error("小程序、业务模块与 VPS 路由不一致");
  const record = { version: 1, ...input, output: outputDigest(staging), routes: routes.size };
  fs.writeFileSync(path.join(staging, manifest), JSON.stringify(record, null, 2) + "\n");
  return verifyRelease(staging);
}

// 同一文件系统内改名。候选目录已完成核验才切换，失败时恢复旧目录。
function publish(staging, target) {
  const previous = target + "-previous";
  if (fs.existsSync(previous)) throw Error("检测到未完成的上次构建，请先核对 .runtime-previous");
  const replacing = fs.existsSync(target);
  if (replacing) {
    if (!fs.lstatSync(target).isDirectory()) throw Error("原运行路径不是目录");
    fs.renameSync(target, previous);
  }
  try {
    fs.renameSync(staging, target);
  } catch (error) {
    if (replacing) fs.renameSync(previous, target);
    throw error;
  }
  if (replacing) fs.rmSync(previous, { recursive: true });
}

function build(target = runtimePath, stage = prepare) {
  const lock = target + "-build-lock";
  try { fs.mkdirSync(lock); } catch (error) {
    if (error.code === "EEXIST") throw Error("已有构建或上次构建被中断，请核对 .runtime-build-lock");
    throw error;
  }
  let staging;
  try {
    staging = fs.mkdtempSync(target + "-stage-");
    const info = stage(staging);
    publish(staging, target);
    return info;
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    fs.rmdirSync(lock);
  }
}

if (require.main === module) {
  try {
    const result = build();
    console.log("VPS 构建通过", result.source.slice(0, 12), result.routes, "条路由，", result.assets, "张分类图");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = { build, publish };

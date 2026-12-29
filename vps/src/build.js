const fs = require("node:fs");
const path = require("node:path");
const { syncShared } = require("../../scripts/sync-cloudfunctions");
const { discover } = require("../../scripts/audit-cloud-coverage");
const modules = require("./modules");
const { SetupError, publicProblem } = require("./config");
const {
  runtimePath, cloudPath, excluded, manifest, jsFiles, sourceInfo, outputDigest, checkedOutput, routesFrom, verifyRelease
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
    throw new SetupError("小程序、业务模块与 VPS 路由不一致，请执行 node scripts/audit-cloud-coverage.js --backend vps");
  const record = { version: 1, ...input, output: outputDigest(staging), routes: routes.size };
  fs.writeFileSync(path.join(staging, manifest), JSON.stringify(record, null, 2) + "\n");
}

// lstat 也识别目标已经不存在的软链接，不能用 existsSync 后覆盖它。
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const interrupted = "运行目录和 .runtime-previous 同时存在，请保留两份并改用独立发布目录";

function previousOutput(dir) {
  try { return checkedOutput(dir); } catch (cause) {
    throw new SetupError("旧运行目录无法通过清单核验，已保留原文件，请改用独立发布目录", { cause });
  }
}

function restorePrevious(target) {
  const previous = target + "-previous";
  if (!stat(previous)) return;
  if (stat(target)) throw new SetupError(interrupted);
  previousOutput(previous);
  fs.renameSync(previous, target);
}

// 切换时再核对一次，只逐项清理确认过的旧生成文件。并发出现的其他文件会让 rmdir 失败。
function removePrevious(previous, digest) {
  const { files, record } = previousOutput(previous);
  if (record.output !== digest) throw Error("旧运行目录在切换期间已变化");
  for (const file of files) fs.unlinkSync(file);
  for (const name of [...modules, "shared"]) fs.rmdirSync(path.join(previous, name));
  fs.unlinkSync(path.join(previous, manifest));
  fs.rmdirSync(previous);
}

// 同一文件系统内改名。候选目录已完成核验才切换，失败时恢复旧目录。
function publish(staging, target) {
  staging = path.resolve(staging);
  target = path.resolve(target);
  const previous = target + "-previous";
  if (!fs.lstatSync(staging).isDirectory() || path.dirname(staging) !== path.dirname(target) ||
      staging === target || staging === previous) throw new SetupError("候选和运行目录必须是同级的独立目录");
  if (stat(previous)) throw new SetupError(interrupted);
  const info = verifyRelease(staging);
  const old = stat(target) && previousOutput(target).record;
  if (old) fs.renameSync(target, previous);
  try {
    fs.renameSync(staging, target);
  } catch (error) {
    if (old) {
      try { restorePrevious(target); } catch (cause) {
        throw new SetupError("切换失败且无法恢复旧目录，请保留 .runtime-previous 并核对运行路径及权限", { cause });
      }
    }
    throw error;
  }
  if (old) {
    try { removePrevious(previous, old.output); } catch (cause) {
      throw new SetupError("新版本已切换，旧目录清理未完成，请保留 .runtime-previous 并核对后再重启", { cause });
    }
  }
  return info;
}

function build(target = runtimePath, stage = prepare) {
  target = path.resolve(target);
  const lock = target + "-build-lock";
  try { fs.mkdirSync(lock, { mode: 0o700 }); } catch (error) {
    if (error.code === "EEXIST") throw new SetupError("已有构建或上次构建被中断，请核对 .runtime-build-lock，切勿强制清理");
    throw error;
  }
  let staging, created;
  try {
    restorePrevious(target);
    staging = fs.mkdtempSync(target + "-stage-");
    created = fs.lstatSync(staging);
    stage(staging);
    return publish(staging, target);
  } finally {
    try {
      const remaining = created && stat(staging);
      if (remaining && remaining.dev === created.dev && remaining.ino === created.ino)
        fs.rmSync(staging, { recursive: true });
    } finally {
      fs.rmdirSync(lock);
    }
  }
}

if (require.main === module) {
  try {
    const result = build();
    console.log("VPS 构建通过", result.source.slice(0, 12), result.routes, "条路由，", result.assets, "张分类图");
  } catch (error) {
    console.error(publicProblem(error));
    process.exitCode = 1;
  }
}
module.exports = { build, publish };

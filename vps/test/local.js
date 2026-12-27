// npm run test:local [-- --packed]。不读取本机服务配置，源码和编译包分别写入新空库。
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isolatedPostgres } = require("./isolated-postgres");
const { build } = require("../src/build");

const vps = path.resolve(__dirname, "..");
const argPath = key => process.env[key] && path.resolve(process.env.INIT_CWD || process.cwd(), process.env[key]);

async function runLocal(args) {
  if (args.length > 1 || args.some(arg => arg !== "--packed")) throw Error("用法：npm --prefix vps run test:local [-- --packed]");
  const mp4 = argPath("TEST_MP4"), compiler = argPath("MINIPROGRAM_CI_DIR");
  const packed = args.includes("--packed");
  if (mp4) {
    const source = fs.statSync(mp4);
    if (!source.isFile() || source.size <= 5 * 1024 * 1024 || source.size >= 25 * 1024 * 1024)
      throw Error("TEST_MP4 需要大于 5 MiB 且小于 25 MiB 的 MP4 文件");
  }
  const release = build();
  console.log("VPS 构建通过，%d 条路由，%d 条迁移", release.routes, release.migrations);

  let signal = "", child, timer;
  const stop = name => {
    if (signal) return;
    signal = name;
    if (!child?.pid) return;
    // node:test 及打包器会再启动子进程，仅向本次启动的独立进程组转发信号。
    const terminate = sig => {
      try { process.kill(-child.pid, sig); } catch (error) { if (error.code !== "ESRCH") throw error; }
    };
    terminate("SIGTERM");
    timer = setTimeout(() => terminate("SIGKILL"), 5000);
    timer.unref();
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const name of signals) process.on(name, stop);
  let instance;
  try {
    instance = await isolatedPostgres();
    const { address, dir, sql } = instance;
    const env = { PATH:process.env.PATH, HOME:dir, TMPDIR:dir, NODE_ENV:"test" };
    if (mp4) env.TEST_MP4 = mp4;
    if (compiler) env.MINIPROGRAM_CI_DIR = compiler;
    async function execute(database, argv) {
      if (signal) return;
      await new Promise((resolve, reject) => {
        child = spawn(process.execPath, argv, {
          cwd:vps, detached:true, stdio:"inherit",
          env:{ ...env, TEST_MIGRATION_DATABASE_URL:address("erp_migration", database),
            TEST_DATABASE_URL:address("erp_app", database) }
        });
        child.once("error", reject);
        child.once("close", code => {
          clearTimeout(timer);
          child = null;
          if (signal || code === 0) resolve();
          else reject(Error(database === "source_test" ? "VPS 源码测试失败" : "微信编译包联调失败"));
        });
      });
    }
    const tests = fs.readdirSync(__dirname).filter(f => f.endsWith(".test.js")).sort().map(f => path.join("test", f));
    if (!tests.includes(path.join("test", "integration.test.js"))) throw Error("缺少集成测试");
    await execute("source_test", ["--test", ...tests]);
    if (packed && !signal) {
      sql("postgres", `
        CREATE DATABASE compiled_test OWNER erp_migration;
        REVOKE ALL ON DATABASE compiled_test FROM PUBLIC;
        GRANT CONNECT ON DATABASE compiled_test TO erp_app;
      `);
      await execute("compiled_test", ["../scripts/check-miniprogram-package.js", "--test-vps"]);
    }
  } finally {
    clearTimeout(timer);
    for (const name of signals) process.off(name, stop);
    if (instance) {
      instance.close();
      console.log("本次临时 PostgreSQL 已停止，测试目录已移除");
    }
    if (signal) process.exitCode = 128 + os.constants.signals[signal];
  }
}

runLocal(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

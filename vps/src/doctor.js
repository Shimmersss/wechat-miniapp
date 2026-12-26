const { runtime } = require("./runtime");
const { createApp } = require("./app");
const { inspectDatabase } = require("./readiness");
const { publicProblem, readTls, SetupError } = require("./config");

async function doctor(strict = false) {
  const system = runtime();
  const { pool, release, config } = system;
  let app;
  try {
    const https = readTls();
    app = await createApp({ ...system, https });
    await app.ready();
    const database = await inspectDatabase(pool, release, true);
    const problems = database.problems.slice();
    if (strict) {
      if (!config.production) problems.push("发布检查需要 NODE_ENV=production");
      problems.push(...config.warnings);
    }
    return {
      ok: !problems.length,
      release: release.source.slice(0, 12), routes: release.routes, assets: release.assets,
      mode: config.production ? "production" : "local", tls: !!https,
      migrations: database.history, problems, warnings: config.warnings
    };
  } finally {
    if (app) await app.close();
    await pool.end();
  }
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== "--strict")) throw new SetupError("仅支持 --strict 或不带参数");
    const result = await doctor(args.length === 1);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  })().catch(error => {
    const problem = ["42883", "42P01", "3F000"].includes(error.code)
      ? "数据库尚未完成初始化，请先检查 migrate:status" : publicProblem(error);
    console.error(JSON.stringify({ ok: false, problems: [problem] }));
    process.exitCode = 1;
  });
}
module.exports = { doctor };

// 在独立实例里对照性能迁移前后的同批数据。只根据结果等价性判定通过，耗时留给操作者比较。
const { execFileSync } = require("node:child_process");
const { createPool } = require("../src/db");
const { migrations } = require("../src/schema");
const { isolatedPostgres } = require("./isolated-postgres");
const { prepareHistory } = require("./prepare-history");

const baseline = "20261227151000_scanned_codes.sql";
const suites = ["report-visits", "retail-sql", "stock-cards", "sales-register"];

async function run() {
  const history = migrations().filter(row => row.version <= baseline);
  if (history.at(-1)?.version !== baseline) throw Error("找不到性能改动前的迁移版本");
  const instance = await isolatedPostgres();
  try {
    const db = "source_test";
    const url = new URL(instance.address("erp_migration", db));
    const pool = createPool(url.href);
    try {
      const client = await pool.connect();
      try { await prepareHistory(client, history); } finally { client.release(true); }
    } finally { await pool.end(); }

    console.log("已在独立测试库应用 %d 份历史迁移，时间单位为毫秒", history.length);
    const env = {
      PATH: process.env.PATH, TMPDIR: instance.dir, HOME: instance.dir,
      PGHOST: url.hostname, PGPORT: url.port, PGUSER: url.username, PGPASSWORD: url.password,
      PGDATABASE: db, PGSSLMODE: "disable", PGCLIENTENCODING: "UTF8"
    };
    for (const name of suites) {
      const script = name + "-performance.sql";
      console.log("\n%s", script);
      // 脚本在自身事务中补样、比对、计时并回滚，下一项从相同的历史版本开始。
      execFileSync("psql", ["-Xqw", "-v", "ON_ERROR_STOP=1", "-f", script],
        { cwd: __dirname, env, stdio: ["ignore", "inherit", "inherit"] });
    }
    console.log("性能回归全部通过");
  } finally {
    instance.close();
  }
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

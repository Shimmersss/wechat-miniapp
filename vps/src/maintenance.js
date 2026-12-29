const { runtime } = require("./runtime");
const { requireReady } = require("./readiness");
const { publicProblem, SetupError } = require("./config");

(async () => {
  const { pool, rpc, release } = runtime();
  try {
    if (!process.env.MAINTENANCE_KEY) throw new SetupError("维护任务需要独立的维护密钥");
    await requireReady(pool, release);
    await rpc("agent_release_expired", {});
    const maintenance = require("../.runtime/shared/maintenance-runtime");
    const result = await maintenance.run({
      Type: "Timer",
      TriggerName: maintenance.triggerName(),
      Time: new Date().toISOString(),
    }, {});
    console.log(JSON.stringify(result));
    if (result.code || !result.data.backupComplete || !result.data.gcComplete) process.exitCode = 1;
  } finally {
    await pool.end();
  }
})().catch((error) => {
  console.error(publicProblem(error));
  process.exitCode = 1;
});

const { runtime } = require("./runtime");

(async () => {
  const { pool, rpc } = runtime();
  try {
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
  console.error(error.message);
  process.exitCode = 1;
});

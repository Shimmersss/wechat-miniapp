const { runtime } = require("./runtime");
const { createApp } = require("./app");
const { readTls, publicProblem } = require("./config");
const { requireReady } = require("./readiness");

async function start() {
  const system = runtime();
  const { config, pool, release } = system;
  pool.on("error", error => console.error("[pg] idle connection", error.code));
  let app;
  try {
    const https = readTls();
    await requireReady(pool, release);
    app = await createApp({ ...system, https, logger: true });
    await app.listen({ host: config.host, port: config.port });
    app.log.info({ release: release.source.slice(0, 12), routes: release.routes }, "ready");
    for (const warning of config.warnings) app.log.warn(warning);
  } catch (error) {
    if (app) await app.close().catch(() => {});
    await pool.end();
    throw error;
  }

  let draining;
  function stop() {
    if (!draining) draining = (async () => {
      const timer = setTimeout(() => app.server.closeAllConnections(), 30000);
      timer.unref();
      try {
        await app.close();
      } finally {
        clearTimeout(timer);
        await pool.end();
      }
    })();
    return draining;
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
    stop().catch(error => { console.error(publicProblem(error)); process.exitCode = 1; });
  });
  return { app, stop };
}
if (require.main === module) start().catch(error => {
  console.error(publicProblem(error));
  process.exitCode = 1;
});
module.exports = { start };

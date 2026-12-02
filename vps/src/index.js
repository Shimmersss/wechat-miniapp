const fs = require("node:fs");
const { runtime } = require("./runtime");
const { createApp } = require("./app");

(async () => {
  const { TLS_CERT_FILE, TLS_KEY_FILE } = process.env;
  if (!!TLS_CERT_FILE !== !!TLS_KEY_FILE) throw new Error("需同时配置 TLS 证书和私钥");
  if (TLS_CERT_FILE && /^http:/.test(process.env.PUBLIC_ORIGIN || "")) throw new Error("PUBLIC_ORIGIN 为 HTTP 时不要配置 TLS 证书");
  const https = TLS_CERT_FILE ? { cert: fs.readFileSync(TLS_CERT_FILE), key: fs.readFileSync(TLS_KEY_FILE) } : undefined;
  const system = runtime();
  system.pool.on("error", (error) => console.error("[pg] idle connection", error.code));
  let app;
  try {
    const initialized = await system.pool.query("SELECT role_key FROM roles WHERE role_key = 'boss'");
    if (!initialized.rowCount) throw new Error("数据库尚未初始化，请先执行 VPS 迁移");
    app = await createApp({ ...system, https, logger: true });
    await app.listen({ host: process.env.HOST || "127.0.0.1", port: Number(process.env.PORT || 3000) });
  } catch (error) {
    await system.pool.end();
    throw error;
  }
  async function stop() {
    await app.close();
    await system.pool.end();
  }
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
    stop().catch((error) => { console.error(error.message); process.exitCode = 1; });
  });
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

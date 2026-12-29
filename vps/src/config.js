const fs = require("node:fs");
const tls = require("node:tls");

class SetupError extends Error {}

function publicProblem(error) {
  if (error instanceof SetupError) return error.message;
  const code = /^[A-Z0-9_]{2,40}$/.test(error?.code || "") ? "（" + error.code + "）" : "";
  return "VPS 服务初始化失败，请核对运行配置、数据库与构建文件" + code;
}

function integer(env, key, fallback, min, max) {
  const raw = env[key] ?? String(fallback);
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max)
    throw new SetupError(key + " 必须是 " + min + " 到 " + max + " 的整数");
  return Number(raw);
}

const local = host => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
const isLocalHttp = (url, env = process.env) => url.protocol === "http:" && env.NODE_ENV !== "production" && local(url.hostname);

function databaseUrl(value, name = "DATABASE_URL", env = process.env) {
  // URL 中的 options 等字段会覆盖连接池中固定的角色、超时和连接目标。
  try {
    const url = new URL(value);
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || !url.hostname ||
        !/^\/[^/]+$/.test(url.pathname) || url.hash || url.password === "REPLACE_ME") throw Error();
    if (env.NODE_ENV === "production" && !local(url.hostname)) throw Error();
    for (const key of url.searchParams.keys()) {
      if (!["sslmode", "sslcert", "sslkey", "sslrootcert"].includes(key)) throw Error();
    }
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url;
  } catch {
    throw new SetupError(name + " 需要明确的 PostgreSQL 账号、主机和库名，正式环境仅用回环地址，连接参数仅允许 SSL 设置");
  }
}

function settings(env = process.env) {
  const production = env.NODE_ENV === "production";
  const host = env.HOST || "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new SetupError("HOST 只允许回环地址，请通过反向代理提供外部访问");
  const port = integer(env, "PORT", 3000, 1, 65535);
  integer(env, "PG_POOL_MAX", 8, 1, 100);
  integer(env, "SESSION_HOURS", 12, 1, 8760);
  integer(env, "AGENT_LOCK_MINUTES", 30, 5, 1440);
  if (!["capitalize","separate"].includes(env.REPAIR_INTERNAL_COST_POLICY || "capitalize"))
    throw new SetupError("REPAIR_INTERNAL_COST_POLICY 仅支持 capitalize 或 separate");
  if (env.SHARE_HOURS != null && !(Number(env.SHARE_HOURS) >= 1 && Number(env.SHARE_HOURS) <= 720))
    throw new SetupError("SHARE_HOURS 需要在 1 到 720 小时之间");
  if (!["0", "1"].includes(env.TRUST_LOOPBACK_PROXY ?? "0")) throw new SetupError("TRUST_LOOPBACK_PROXY 应为 0 或 1");

  let url;
  try { url = new URL(env.PUBLIC_ORIGIN); } catch { throw new SetupError("PUBLIC_ORIGIN 地址无效"); }
  if (!(url.protocol === "https:" || isLocalHttp(url, env)) || url.href !== url.origin + "/" ||
      url.username || url.password || (production && (local(url.hostname) || url.hostname === "miniapp-api.example.com")))
    throw new SetupError("PUBLIC_ORIGIN 必须为不含路径的 HTTPS 地址，开发环境的回环地址可用 HTTP");
  if (!!env.TLS_CERT_FILE !== !!env.TLS_KEY_FILE) throw new SetupError("请同时配置 TLS 证书和私钥");
  if (env.TLS_CERT_FILE && url.protocol === "http:") throw new SetupError("HTTP 本机联调不能同时启用 TLS");
  databaseUrl(env.DATABASE_URL, "DATABASE_URL", env);

  const keys = ["MEDIA_SIGNING_KEY", "ANALYTICS_HASH_KEY", "MAINTENANCE_KEY"];
  for (const key of keys) {
    if (!production && key === "MAINTENANCE_KEY" && !env[key]) continue;
    if (Buffer.byteLength((env[key] || "").trim()) < 32) throw new SetupError(key + " 至少需要 32 字节");
  }
  const values = keys.map(key => env[key]).filter(Boolean);
  if (new Set(values).size !== values.length) throw new SetupError("媒体、访客统计和维护必须使用各自的密钥");
  if (!!env.WX_APP_ID !== !!env.WX_APP_SECRET) throw new SetupError("请同时配置微信 AppID 和密钥");
  if (!["release", "trial", "develop"].includes(env.WX_CODE_ENV_VERSION ?? "release") ||
      !["true", "false"].includes(env.WX_CODE_CHECK_PATH ?? "true"))
    throw new SetupError("小程序码版本或路径检查配置无效");
  const warnings = [];
  if (!env.WX_APP_ID) warnings.push("未配置微信登录和小程序码凭据");
  if (!env.MAINTENANCE_KEY) warnings.push("未配置维护密钥");
  if (production && (env.WX_CODE_CHECK_PATH === "false" || (env.WX_CODE_ENV_VERSION || "release") !== "release"))
    warnings.push("小程序码当前为测试配置");
  return { origin: url.origin, host, port, production, warnings };
}

function readTls(env = process.env) {
  if (!env.TLS_CERT_FILE) return undefined;
  try {
    const options = { cert: fs.readFileSync(env.TLS_CERT_FILE), key: fs.readFileSync(env.TLS_KEY_FILE) };
    tls.createSecureContext(options);
    return options;
  } catch { throw new SetupError("本机 TLS 证书或私钥无法使用"); }
}
module.exports = { settings, readTls, databaseUrl, isLocalHttp, SetupError, publicProblem };

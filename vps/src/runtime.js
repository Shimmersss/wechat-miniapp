const { createPool, createRpc } = require("./db");
const { createStorage } = require("./storage");

/** 开发者工具的 image 组件不接受自签证书，本机调试允许回环地址走 HTTP；生产环境始终要求 HTTPS。 */
function isLocalHttp(origin) {
  return origin.protocol === "http:" && process.env.NODE_ENV !== "production"
    && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
}

function runtime() {
  const origin = new URL(process.env.PUBLIC_ORIGIN || "");
  if (!(origin.protocol === "https:" || isLocalHttp(origin)) || origin.href !== origin.origin + "/")
    throw new Error("PUBLIC_ORIGIN 必须为不含路径的 HTTPS 地址（非生产环境的本机回环地址可用 HTTP）");
  const key = process.env.MEDIA_SIGNING_KEY;
  if (!key || Buffer.byteLength(key) < 32) throw new Error("MEDIA_SIGNING_KEY 至少需要 32 字节");
  process.env.STAFF_WECHAT_ONLY = "1";
  if (!process.env.ANALYTICS_HASH_KEY) throw new Error("未配置 ANALYTICS_HASH_KEY");
  const gateway = require("../.runtime/shared/gateway");
  const pool = createPool(process.env.DATABASE_URL, true);
  const rpc = createRpc(pool);
  const storage = createStorage(pool, origin.origin, key);
  gateway.configure(rpc);
  require("../.runtime/shared/storage-provider").configure(storage);
  return { pool, rpc, storage };
}
module.exports = { runtime, isLocalHttp };

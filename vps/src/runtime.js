const { createPool, createRpc } = require("./db");
const { createStorage } = require("./storage");
const { settings, isLocalHttp } = require("./config");
const { verifyRelease } = require("./release");

function runtime() {
  const config = settings();
  const release = verifyRelease();
  process.env.STAFF_WECHAT_ONLY = "1";
  const gateway = require("../.runtime/shared/gateway");
  const pool = createPool(process.env.DATABASE_URL, true);
  const rpc = createRpc(pool);
  const storage = createStorage(pool, config.origin, process.env.MEDIA_SIGNING_KEY);
  gateway.configure(rpc);
  require("../.runtime/shared/storage-provider").configure(storage);
  return { pool, rpc, storage, config, release };
}
module.exports = { runtime, isLocalHttp };

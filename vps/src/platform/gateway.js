const crypto = require("node:crypto");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
  }
}

function fail(status, message) {
  throw new HttpError(status, message);
}

function text(value, label, max = 100) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max)
    fail(400, `${label}格式无效`);
  return value.trim();
}

function secret(name) {
  const value = process.env[name];
  if (!value) fail(503, `VPS 服务缺少配置 ${name}`);
  return value;
}

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const hmac = (key, value) => crypto.createHmac("sha256", key).update(value).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");
const statuses = {
  P0400: 400, P0401: 401, P0403: 403, P0404: 404, P0409: 409,
  P0410: 410, P0413: 413, P0429: 429, P0503: 503,
};

let execute;
function configure(rpc) {
  execute = rpc;
}

async function rpc(name, params) {
  try {
    return await execute(name, params);
  } catch (error) {
    const status = statuses[error.code];
    if (status) fail(status, error.message);
    console.error("[pg]", name, error.code || error.name);
    fail(500, "数据服务异常");
  }
}

function tokenHash(headers) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(headers.authorization || "");
  return match ? hash(match[1]) : "";
}

// The shared business modules describe route triples. Fastify registers them directly.
const createHandler = (routes) => routes;

module.exports = { configure, createHandler, HttpError, fail, text, secret, rpc, tokenHash, hash, hmac, newToken };

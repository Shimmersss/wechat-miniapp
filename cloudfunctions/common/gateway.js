/**
 * 云函数通用骨架：路由、响应信封、身份与 PG 网关调用。
 * 源文件在 cloudfunctions/common/，部署前由 scripts/sync-cloudfunctions.js 复制到各函数的 shared/。
 *
 * 小程序 → wx.cloud.callFunction({ name, data: { path, method, data, headers } })
 * 返回与旧 HTTP 后端相同的信封 { code: 0, data, message }，code 为 HTTP 状态码语义。
 */
const crypto = require("node:crypto");

// wx-server-sdk 体积大，只有 wx.cloud.callFunction 通道需要；HTTPS 网关请求不加载，缩短冷启动。
let wxCloud;
function wechatContext() {
  if (!wxCloud) {
    wxCloud = require("wx-server-sdk");
    wxCloud.init({ env: wxCloud.DYNAMIC_CURRENT_ENV });
  }
  return wxCloud.getWXContext();
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const hmac = (key, value) =>
  crypto.createHmac("sha256", key).update(value).digest("hex");
const newToken = () => crypto.randomBytes(32).toString("base64url");

function text(value, label, max = 100) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max)
    fail(400, `${label}格式无效`);
  return value.trim();
}

function secret(name) {
  const value = process.env[name];
  if (!value) fail(503, `云函数缺少配置 ${name}`);
  return value;
}

function dataEnvironment() {
  const envId = process.env.CLOUDBASE_DATA_ENV_ID || process.env.TCB_ENV || process.env.SCF_NAMESPACE;
  if (!/^[a-z0-9-]+$/.test(envId || "")) fail(503, "无法识别云开发数据环境");
  return envId;
}

// 数据库函数里 RAISE 的自定义错误码 P0xxx → HTTP 状态
const PG_STATUS = { P0400: 400, P0401: 401, P0403: 403, P0404: 404, P0409: 409, P0410: 410, P0413: 413, P0503: 503, P0429: 429 };

/** 调用 PG 存储过程（PostgREST RPC）。API Key 映射 service_role，只在云函数环境变量里。 */
async function rpc(name, params) {
  const envId = dataEnvironment();
  const started = Date.now();
  const res = await fetch(
    `https://${envId}.api.tcloudbasegateway.com/v1/rdb/rest/rpc/${name}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret("CLOUDBASE_API_KEY")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params),
    },
  );
  const body = await res.text();
  if (!res.ok || Date.now() - started >= 1000) console.log(`[rpc] ${name} ${res.status} ${Date.now() - started}ms`);
  const parsed = body ? JSON.parse(body) : null;
  if (!res.ok) {
    // 网关把数据库错误码包成 DATABASE_<SQLSTATE>
    const status = PG_STATUS[String(parsed?.code || "").replace(/^DATABASE_/, "")];
    if (status) fail(status, parsed.message);
    console.error(`[rpc] ${name} failed`, parsed?.code, parsed?.message);
    fail(500, "数据服务异常");
  }
  return parsed;
}

/** 解析 Authorization 头里的会话令牌，返回令牌哈希或空串 */
function tokenHash(headers) {
  const auth = headers?.Authorization || headers?.authorization || "";
  const match = /^Bearer (.{20,200})$/.exec(auth);
  return match ? hash(match[1]) : "";
}

function httpResponse(result) {
  return {
    statusCode: result.code || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    body: JSON.stringify(result),
  };
}

/**
 * @param {Array<[method, path, handler]>} routes handler(ctx) 返回 data
 * ctx: { openid, data, headers, requestId }
 */
function createHandler(routes) {
  async function dispatch(event, context, openid, transport = "wechat", sessionRow = null) {
    const started = Date.now();
    const method = String(event?.method || "GET").toUpperCase();
    const path = String(event?.path || "");
    let failed = false;
    let params = {};
    const route = routes.find(([m, pattern]) => {
      if (m !== method) return false;
      const parts = pattern.split('/');
      const values = path.split('/');
      if (parts.length !== values.length) return false;
      const matched = {};
      for (let i = 0; i < parts.length; i++) {
        if (parts[i].startsWith(':')) {
          if (!values[i]) return false;
          matched[parts[i].slice(1)] = values[i];
        } else if (parts[i] !== values[i]) return false;
      }
      params = matched;
      return true;
    });
    try {
      if (!route) fail(404, `接口尚未迁移到云开发：${method} ${path}`);
      const data = await route[2]({
        openid,
        transport,
        sessionRow,
        params,
        data: event.data || {},
        headers: event.headers || {},
        requestId: context?.request_id || "",
      });
      return { code: 0, data: data === undefined ? null : data, message: "ok" };
    } catch (e) {
      failed = true;
      const status = e instanceof HttpError ? e.statusCode : 500;
      if (status >= 500) console.error(`[api] ${method} ${path}`, e);
      return {
        code: status,
        data: null,
        message: status >= 500 && !(e instanceof HttpError) ? "服务异常" : e.message,
      };
    } finally {
      if (failed || Date.now() - started >= 1000) console.log(`[api] ${method} ${route?.[1] || "unknown"} ${Date.now() - started}ms`);
    }
  }

  return async (event, context) => {
    if (!event?.httpMethod)
      return dispatch(event, context, wechatContext().OPENID || "");
    if (process.env.XIAMU_HTTP_API !== "1" || event.httpMethod !== "POST")
      return httpResponse({ code: 405, data: null, message: "请求方式不受支持" });

    let request;
    try {
      const body = event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf8")
        : event.body;
      request = JSON.parse(body);
      if (!request || typeof request.path !== "string" || typeof request.method !== "string")
        throw new Error("invalid request");
    } catch {
      return httpResponse({ code: 400, data: null, message: "请求格式无效" });
    }

    // Identity and credentials come from the real HTTP headers, never from the JSON envelope.
    const headers = {};
    for (const [name, value] of Object.entries(event.headers || {})) {
      if (typeof value === "string") headers[name.toLowerCase()] = value;
    }
    const freshLogin = request.method.toUpperCase() === "POST" &&
      (request.path === "/auth/wx-login" || request.path === "/auth/staff-wechat-login");
    try {
      const h = freshLogin ? "" : tokenHash(headers);
      const sessionRow = h ? await rpc("api_http_session_user", { p_token_hash: h }) : null;
      const openid = sessionRow?.user?.openid || "";
      if (!freshLogin && headers.authorization && !openid)
        return httpResponse({ code: 401, data: null, message: "请先登录" });
      return httpResponse(await dispatch({
        method: request.method,
        path: request.path,
        data: request.data,
        headers,
      }, context, openid, "https", sessionRow));
    } catch {
      return httpResponse({ code: 503, data: null, message: "会话服务暂不可用" });
    }
  };
}

module.exports = {
  HttpError,
  fail,
  hash,
  hmac,
  newToken,
  text,
  secret,
  dataEnvironment,
  rpc,
  tokenHash,
  createHandler,
};

const { gzip } = require("node:zlib");
const { promisify } = require("node:util");

const compress = promisify(gzip);
const MIN_BYTES = 1536;
const MAX_BYTES = 512 * 1024;
const MAX_JOBS = 4;
const lookups = new Set(["/sales/scan", "/sales/candidates", "/sales/checkout"]);
const collections = new Set([
  "/shop/units", "/shop/categories", "/shop/facets", "/shop/covers", "/units",
  "/models/library", "/stats/insights", "/sales/register"
]);

// 只为明确支持 gzip 的客户端压缩。未声明、禁用、格式不明或更偏好 identity 时保留原文。
function acceptsGzip(value) {
  if (typeof value !== "string") return false;
  let zip, identity = 0;
  for (const item of value.toLowerCase().split(",")) {
    const token = item.trim();
    if (!/^(?:gzip|identity)\b/.test(token)) continue;
    const match = /^(gzip|identity)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/.exec(token);
    if (!match) return false;
    const weight = Number(match[2] ?? 1);
    if (match[1] === "identity") identity = weight;
    else zip = Math.min(zip ?? 1, weight);
  }
  return zip > 0 && zip >= identity;
}

// 登录、联系方式、分享链接、下载和写入回执不进入压缩器。保持原有 no-store 和逐次权限核验。
function jsonDelivery() {
  let jobs = 0;
  return function options(method, path) {
    // 三个 POST 只扫描、回读设备、核价，收款与退款接口不在内。
    if (!(method === "GET" && collections.has(path)) && !(method === "POST" && lookups.has(path))) return {};
    const cards = path === "/shop/units" || path === "/units";
    return {
      async onSend(request, reply, body) {
        if (reply.statusCode !== 200 || typeof body !== "string" ||
            (cards && request.query.view !== "cards") || request.headers["x-channel"] ||
            reply.hasHeader("content-encoding") ||
            !/^application\/json\b/i.test(reply.getHeader("content-type") || "")) return body;
        if (path === "/sales/checkout") {
          const { customer, phone, remark, customerRequestId, receipts } = request.body || {};
          if (customer || phone || remark || customerRequestId || receipts?.length) return body;
        }
        const size = Buffer.byteLength(body);
        if (size < MIN_BYTES || size > MAX_BYTES) return body;
        const vary = reply.getHeader("vary");
        reply.header("Vary", vary ? vary + ", Accept-Encoding" : "Accept-Encoding");
        // 不为过载时的压缩额外排队，上传和图片处理也需要工作线程。
        if (jobs >= MAX_JOBS || !acceptsGzip(request.headers["accept-encoding"])) return body;
        jobs++;
        try {
          const bytes = await compress(body, { level: 3 });
          if (bytes.length >= size) return body;
          reply.removeHeader("content-length");
          reply.header("Content-Encoding", "gzip");
          return bytes;
        } catch {
          return body;
        } finally {
          jobs--;
        }
      }
    };
  };
}

module.exports = { jsonDelivery, acceptsGzip };

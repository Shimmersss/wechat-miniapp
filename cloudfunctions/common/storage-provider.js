const { fail, secret, dataEnvironment } = require("./gateway");

const origin = () => `https://${dataEnvironment()}.api.tcloudbasegateway.com`;

function request(path, { method, body, headers }) {
  return fetch(origin() + "/v1/storages/" + path, {
    method,
    body,
    headers: { Authorization: `Bearer ${secret("CLOUDBASE_API_KEY")}`, ...headers },
    signal: AbortSignal.timeout(Number(process.env.STORAGE_TIMEOUT_MS) || 12000),
  });
}

function thumbnailUrl(signedUrl) {
  const url = new URL(signedUrl);
  const rule = "imageMogr2/thumbnail/360x360/format/webp/quality/60";
  url.search += (url.search ? "&" : "?") + rule;
  return url.href;
}

async function put(_bucket, _key, bytes, mime, { timeout }, sign) {
  const signed = await sign();
  const url = signed.fullURL || (signed.url && new URL(signed.url, origin()).href);
  if (!url) fail(503, "上传链接获取失败");
  return fetch(url, {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: bytes,
    signal: AbortSignal.timeout(timeout),
  });
}

module.exports = { origin, request, thumbnailUrl, put };

const { fail } = require("./shared/gateway");
const { wechatCode } = require("./shared/wechat-code");

const provider = wechatCode({
  wx: {
    appId: process.env.WX_APP_ID,
    secret: process.env.WX_APP_SECRET,
    envVersion: process.env.WX_CODE_ENV_VERSION || "release",
    checkPath: process.env.WX_CODE_CHECK_PATH !== "false",
  },
});

const cache = new Map();
const pending = new Map();
const maxSize = 12 * 1024 * 1024;
let used = 0;

function discard(key) {
  const value = cache.get(key);
  if (value) used -= value.image.base64.length;
  cache.delete(key);
}

function store(key, image) {
  while (cache.size && (used + image.base64.length > maxSize || cache.size >= 128)) {
    discard(cache.keys().next().value);
  }
  if (image.base64.length > maxSize) return image;
  cache.set(key, { image, expires: Date.now() + 3600000 });
  used += image.base64.length;
  return image;
}

// 在调用方核实分享仍有效、渠道和当前用户权限之后，才复用同一页面的小程序码。
async function withCode(record, page) {
  if (!provider.configured()) {
    return { ...record, qrcode: null, qrcodeStatus: "unconfigured", message: "暂无法生成可扫码海报，请使用小程序卡片分享" };
  }
  const key = page + "?" + record.shareId;
  const item = cache.get(key);
  if (item?.expires > Date.now()) return { ...record, qrcode: item.image, qrcodeStatus: "ready" };
  discard(key);
  let current = pending.get(key);
  if (!current) {
    if (pending.size >= 16) fail(503, "正在生成的海报过多，请稍后重试");
    current = provider.generate({ page, shareId: record.shareId })
      .then(image => store(key, image)).finally(() => pending.delete(key));
    pending.set(key, current);
  }
  return { ...record, qrcode: await current, qrcodeStatus: "ready" };
}
module.exports = { withCode, configured: provider.configured };

// 按后端隔离，白名单只允许公开海报和分类。旧签名失效前主动丢弃。
const prefix = 'public-shop-v1:' + require('../config/index').gatewayBaseUrl + ':';
const ttl = { catalog: 180000, banners: 90000 };
function snapshot(key) {
  try {
    const saved = wx.getStorageSync(prefix + key);
    if (ttl[key] && saved && saved.until > Date.now() && Array.isArray(saved.value)) return saved.value;
  } catch (_) { /* 存储不可用时照常联网 */ }
}
function save(key, value) {
  if (!ttl[key]) return;
  try {
    if (Array.isArray(value)) wx.setStorageSync(prefix + key, { value, until: Date.now() + ttl[key] });
    else wx.removeStorageSync(prefix + key);
  } catch (_) { /* 缓存失败不影响业务 */ }
}
module.exports = { snapshot, save };

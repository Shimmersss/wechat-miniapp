/**
 * 运行环境配置。小程序同时支持两种后端，由本机生成的配置文件决定本次构建连哪一个：
 * - 云函数版：node scripts/configure-cloud-preview.js <网关域名> 生成 cloud.local.js
 * - VPS 版：node scripts/configure-vps.js <HTTPS 域名> 生成 vps.local.js
 * 两个脚本会删掉对方的文件；两份同时存在时视为配置错误，不猜测。
 * 切勿在小程序代码里放任何服务端密钥（数据库账号、第三方 API Key 等），小程序包可被反编译。
 */
const ENV = (() => {
  try {
    return wx.getAccountInfoSync().miniProgram.envVersion; // develop | trial | release
  } catch (error) {
    return 'develop';
  }
})();

function load(name) {
  try {
    return name === 'cloud' ? require('./cloud.local') : require('./vps.local');
  } catch (error) {
    return null;
  }
}
const cloud = load('cloud');
const vps = load('vps');

let backend = '';
let configError = '未配置后端网关，请运行 node scripts/configure-cloud-preview.js <网关域名> 或 node scripts/configure-vps.js <HTTPS 域名>';
if (cloud && vps) configError = '同时存在云函数与 VPS 两份网关配置，请重新运行需要的配置脚本';
else if (vps?.httpBaseUrl) [backend, configError] = ['vps', ''];
else if (cloud?.httpBaseUrl) [backend, configError] = ['cloud', ''];

let gatewayBaseUrl = backend ? (backend === 'vps' ? vps : cloud).httpBaseUrl.replace(/\/+$/, '') : '';
// 本机 VPS 调试地址（http://127.0.0.1 或 localhost）：开发者工具不接受自签证书加载图片，只在开发版放行。
const localHttp = backend === 'vps' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(gatewayBaseUrl);
if (localHttp && ENV !== 'develop') {
  [backend, gatewayBaseUrl] = ['', ''];
  configError = '本机 HTTP 网关只能在开发者工具调试，体验版和正式版请配置 HTTPS 域名';
}
const backendLabel = backend === 'vps' ? 'VPS 网关' : '云开发网关';

/** 后端下发的上传、下载地址是否可信：VPS 只认同一域名，云函数版为 HTTPS 存储签名地址。 */
function isBackendFileUrl(url) {
  if (typeof url !== 'string' || !backend) return false;
  if (backend === 'vps') return url.startsWith(gatewayBaseUrl + '/');
  return /^https:\/\//.test(url);
}

// 品牌信息不写进版本库：scripts/configure-brand.js 生成已忽略的 brand.local.js，未配置时用中性名称。
let brandLocal = {};
try {
  brandLocal = require('./brand.local') || {};
} catch (error) {}
const brandText = (value, fallback) => (typeof value === 'string' && value.trim() ? value.trim() : fallback);
const brandName = brandText(brandLocal.name, '数码门店');
const brand = {
  name: brandName,
  nameEn: brandText(brandLocal.nameEn, ''),
  slogan: brandText(brandLocal.slogan, ''),
  logoText: brandText(brandLocal.logoText, Array.from(brandName)[0]),
  warrantyDays: 90
};

// 两种后端的会话互不通用，存储键分开，切换后端时不会带着另一边的令牌请求。
const sessionPrefix = backend === 'vps' ? 'vps_' : 'xm_';

module.exports = {
  env: ENV,
  backend,
  backendLabel,
  configError,
  gatewayBaseUrl,
  localHttp,
  brandAssetsBaseUrl: backend === 'vps' ? gatewayBaseUrl + '/brand-assets/v1' : (cloud?.brandAssetsBaseUrl || ''),
  isBackendFileUrl,
  timeout: 15000,
  brand,
  /** 分享与标题用：有口号时为「名称 · 口号」 */
  brandTitle: brand.slogan ? brand.name + ' · ' + brand.slogan : brand.name,
  storageKeys: {
    token: sessionPrefix + 'token',
    user: sessionPrefix + 'user',
    channel: sessionPrefix + 'channel',
    visitorId: sessionPrefix + 'vid',
    searchHistory: 'xm_search_history',
    workbenchTools: 'xm_workbench_tools',
    inboundPreferences: 'xm_inbound_preferences'
  }
};

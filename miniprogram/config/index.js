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

const gatewayBaseUrl = backend ? (backend === 'vps' ? vps : cloud).httpBaseUrl.replace(/\/+$/, '') : '';
const backendLabel = backend === 'vps' ? 'VPS 网关' : '云开发网关';

/** 后端下发的上传、下载地址是否可信：VPS 只认同一域名，云函数版为 HTTPS 存储签名地址。 */
function isBackendFileUrl(url) {
  if (typeof url !== 'string' || !backend) return false;
  if (backend === 'vps') return url.startsWith(gatewayBaseUrl + '/');
  return /^https:\/\//.test(url);
}

// 两种后端的会话互不通用，存储键分开，切换后端时不会带着另一边的令牌请求。
const sessionPrefix = backend === 'vps' ? 'xm_vps_' : 'xm_';

module.exports = {
  env: ENV,
  backend,
  backendLabel,
  configError,
  gatewayBaseUrl,
  brandAssetsBaseUrl: backend === 'vps' ? gatewayBaseUrl + '/brand-assets/v1' : (cloud?.brandAssetsBaseUrl || ''),
  isBackendFileUrl,
  timeout: 15000,
  brand: {
    name: '夏目数码',
    nameEn: 'XIAMU DIGITAL',
    slogan: '让价格透明 · 让产品放心',
    warrantyDays: 90
  },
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

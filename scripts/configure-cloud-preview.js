// 为开发版、体验版和正式版生成公开网关配置，不读取服务端密钥。
const { readFileSync, writeFileSync, rmSync } = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
let settings;
try { settings = JSON.parse(readFileSync(path.join(root, '.local/cloudbase/single-env-gateway.json'), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT' || !process.argv[2]) throw error; }
const gateway = process.argv[2] || settings.domain;
const address = new URL(gateway.includes('://') ? gateway : `https://${gateway}`);
if (address.protocol !== 'https:' || !/^[a-z\d.-]+$/i.test(address.hostname) ||
    address.username || address.password || address.pathname !== '/' || address.search || address.hash) {
  throw new Error('请填写不含路径或凭据的 HTTPS 网关地址');
}

const config = { httpBaseUrl: address.origin };
if (/^[a-z0-9-]+$/.test(settings?.envId || '')) {
  const configured = new URL(settings.domain.includes('://') ? settings.domain : 'https://' + settings.domain);
  if (configured.origin === address.origin)
    config.brandAssetsBaseUrl = 'https://' + settings.envId + '.api.tcloudbasegateway.com/v1/storages/object/public/xiamu-brand-assets/v1';
}
writeFileSync(path.join(root, 'miniprogram/config/cloud.local.js'),
  `// 由 scripts/configure-cloud-preview.js 生成。仅含公开网关地址。\nmodule.exports = ${JSON.stringify(config, null, 2)};\n`);
// 小程序同一时间只连一种后端，切到云函数版时移除 VPS 配置。
rmSync(path.join(root, 'miniprogram/config/vps.local.js'), { force: true });
console.log('已生成小程序云函数版 HTTPS 网关配置');

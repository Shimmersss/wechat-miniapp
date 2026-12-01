// 只生成小程序可公开的地址。
const { writeFileSync, rmSync } = require("node:fs");
const path = require("node:path");

const [gateway, ...extra] = process.argv.slice(2);
if (!gateway || extra.length)
  throw new Error("用法：node scripts/configure-vps.js <HTTPS 域名>");
const origin = new URL(gateway.includes("://") ? gateway : "https://" + gateway);
if (origin.protocol !== "https:" || !/^[a-z\d.-]+$/i.test(origin.hostname) || origin.href !== origin.origin + "/")
  throw new Error("请填写不含路径或凭据的 HTTPS 网关地址");

const config = { httpBaseUrl: origin.origin };
writeFileSync(path.join(__dirname, "../miniprogram/config/vps.local.js"),
  "// 由 scripts/configure-vps.js 生成，仅含公开配置。\nmodule.exports = " + JSON.stringify(config, null, 2) + ";\n");
// 小程序同一时间只连一种后端，切到 VPS 版时移除云函数网关配置。
rmSync(path.join(__dirname, "../miniprogram/config/cloud.local.js"), { force: true });
console.log("已生成小程序 VPS 网关配置");

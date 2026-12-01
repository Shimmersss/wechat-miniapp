// 生成小程序品牌配置（已忽略，不进版本库）。品牌名会显示在页面、分享卡片和标签上。
// 用法：node scripts/configure-brand.js <品牌名> [--en 英文名] [--slogan 口号] [--logo 单字标]
//      node scripts/configure-brand.js --clear   删除配置，恢复中性名称
const { writeFileSync, rmSync } = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");

const target = path.join(__dirname, "../miniprogram/config/brand.local.js");
const { values, positionals } = parseArgs({
  options: { en: { type: "string" }, slogan: { type: "string" }, logo: { type: "string" }, clear: { type: "boolean" } },
  allowPositionals: true,
});
if (values.clear) {
  rmSync(target, { force: true });
  console.log("已删除品牌配置，小程序将显示中性名称");
  process.exit(0);
}
const [name, ...extra] = positionals;
if (!name || extra.length) throw new Error("用法：node scripts/configure-brand.js <品牌名> [--en 英文名] [--slogan 口号] [--logo 单字标]");
const text = (value, max) => {
  const v = String(value || "").trim();
  if (v.length > max || /[<>{}\\]/.test(v)) throw new Error("品牌文字过长或包含不支持的字符");
  return v;
};
const config = { name: text(name, 20) };
if (values.en) config.nameEn = text(values.en, 40);
if (values.slogan) config.slogan = text(values.slogan, 40);
if (values.logo) config.logoText = text(values.logo, 2);
writeFileSync(target, "// 由 scripts/configure-brand.js 生成，仅含公开品牌文字。\nmodule.exports = " + JSON.stringify(config, null, 2) + ";\n");
console.log("已生成小程序品牌配置");

#!/usr/bin/env node
/** 小程序本地验收。使用开发者工具附带的 wcc / wcsc，不读取本机凭据或请求线上接口。 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "../miniprogram");
const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile() && !item.name.startsWith("."))
  .map(item => path.relative(root, path.join(item.parentPath, item.name)).split(path.sep).join("/"))
  .filter(file => !file.startsWith("miniprogram_npm/") && !file.includes("/node_modules/"))
  .sort();
const source = file => fs.readFileSync(path.join(root, file), "utf8");
const paths = ext => files.filter(file => file.endsWith("." + ext) && !file.endsWith(".local.js"));
const app = JSON.parse(source("app.json"));
const groups = app.subPackages || app.subpackages || [];
const pages = app.pages.concat(groups.flatMap(pkg => pkg.pages.map(page => pkg.root + "/" + page)));
const registered = new Set(pages);
assert.equal(registered.size, pages.length, "存在重复注册页面");
for (const item of app.tabBar.list) assert.ok(app.pages.includes(item.pagePath), "底栏页面需在主包中注册");
const routes = new Set(Object.values(require("../miniprogram/constants/routes")).map(v => v.replace(/^\//, "")));
function markup(file, parents = []) {
  assert.ok(!parents.includes(file), "WXML 循环引用 " + file);
  return source(file).replace(/<include\s+src=["']([^"']+)["']\s*\/>/g, (_, target) =>
    markup(path.posix.join(path.posix.dirname(file), target), parents.concat(file)));
}
for (const file of pages) {
  assert.ok(routes.has(file), "路径常量缺少 " + file);
  for (const ext of ["js", "wxml", "json"]) assert.ok(files.includes(file + "." + ext), "页面文件缺失 " + file + "." + ext);
  const content = markup(file + ".wxml");
  assert.ok(/<theme-shell[\s>]/.test(content), file + " 未使用主题外壳");
  if (file.startsWith("packages/staff/") || (file.startsWith("packages/agent/") && !file.includes("/apply/")))
    assert.ok(content.includes('<theme-shell wx:if="{{!accessBlocked}}">'), file + " 受限页面必须在身份变化后撤下内容");
  assert.ok(/\bcreatePage\s*\(/.test(source(file + ".js")), file + " 未使用页面工厂");
}
for (const file of paths("js")) new vm.Script(source(file), { filename: file });
for (const file of paths("json")) {
  const settings = JSON.parse(source(file));
  for (const target of Object.values(settings.usingComponents || {})) {
    if (target.startsWith("plugin://")) continue;
    const base = target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(file), target);
    for (const ext of ["js", "wxml", "json"]) assert.ok(files.includes(base + "." + ext), file + " 引用了不存在的组件 " + base);
  }
}
const style = [...paths("wxss"), ...paths("wxml")].map(source).join("\n");
const tokens = new Set([...style.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
for (const [, key] of style.matchAll(/var\((--[\w-]+)\)/g)) assert.ok(tokens.has(key), "样式变量未定义 " + key);

const main = files.filter(file => !groups.some(p => file.startsWith(p.root + "/")));
const mainSourceBytes = main.reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
assert.ok(mainSourceBytes < 2 * 1024 * 1024, "主包源文件已达 2 MiB，请检查体积并以开发者工具的上传包分析为准");

const tools = process.env.WECHAT_WCC_DIR || "/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec";
function compile(name, args) {
  const bin = path.join(tools, name + (process.platform === "win32" ? ".exe" : ""));
  if (!fs.existsSync(bin)) throw new Error("请将 WECHAT_WCC_DIR 设为开发者工具中包含 wcc 和 wcsc 的目录");
  const result = spawnSync(bin, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr.trim()) throw new Error(name + " 编译诊断 " + (result.stderr || result.status));
}
compile("wcc", [...paths("wxml"), ...paths("wxs")].map(f => "./" + f));
compile("wcsc", ["-js", ...paths("wxss").map(f => "./" + f)]);
console.log(JSON.stringify({
  pages: pages.length, js: paths("js").length, wxml: paths("wxml").length, wxss: paths("wxss").length,
  mainSourceBytes, compiler: "wcc + wcsc", diagnostics: 0
}));

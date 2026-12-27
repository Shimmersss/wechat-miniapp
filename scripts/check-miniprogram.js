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
for (const route of routes) assert.ok(registered.has(route), "路由常量对应页面未注册 " + route);
const cleanMarkup = file => source(file).replace(/<!--[\s\S]*?-->/g, "");
function resolveMarkup(file, target) {
  const resolved = path.posix.normalize(target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(file), target));
  assert.ok(resolved.endsWith(".wxml") && files.includes(resolved), file + " 缺少模板文件 " + target);
  return resolved;
}
function markup(file, parents = [], imports = false) {
  assert.ok(!parents.includes(file), "WXML 循环引用 " + file);
  return cleanMarkup(file).replace(/<(include|import)\s+src=["']([^"']+)["']\s*\/>/g, (raw,kind,target) => {
    if (kind === "import" && !imports) return raw;
    return markup(resolveMarkup(file, target), parents.concat(file), imports);
  });
}

// include 里的模板解析以调用处的源文件为准。开发者工具的编译阶段不会报告缺少的静态模板。
function checkTemplates() {
  const names = file => [...cleanMarkup(file).matchAll(/<template\s+[^>]*?\bname=["']([^"']+)["']/g)].map(m => m[1]);
  let references = 0;
  for (const file of paths("wxml")) {
    const input = cleanMarkup(file);
    const available = new Set(names(file));
    for (const [, src] of input.matchAll(/<import\s+src=["']([^"']+)["']/g)) {
      for (const name of names(resolveMarkup(file, src))) available.add(name);
    }
    for (const [, name] of input.matchAll(/<template\s+[^>]*?\bis=["']([^"'{}]+)["']/g)) {
      assert.ok(available.has(name), file + " 未在本文件声明或导入模板 " + name);
      references++;
    }
  }
  return references;
}
const templates = checkTemplates();
for (const file of pages) {
  assert.ok(routes.has(file), "路径常量缺少 " + file);
  for (const ext of ["js", "wxml", "json"]) assert.ok(files.includes(file + "." + ext), "页面文件缺失 " + file + "." + ext);
  const content = markup(file + ".wxml");
  for (const [, module] of content.matchAll(/<wxs\b[^>]*\bmodule=["'](\w+)["']/g)) {
    assert.ok(new RegExp('<wxs\\b[^>]*\\bmodule=["\']' + module + '["\']').test(source(file + ".wxml")),
      file + " include 不能继承 WXS 作用域，请在入口引入 " + module);
  }
  const shells = content.match(/<theme-shell(?=[\s>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/g) || [];
  assert.equal(shells.length, 1, file + " 必须使用一个主题外壳");
  if (file.startsWith("packages/staff/") || (file.startsWith("packages/agent/") && !file.includes("/apply/")))
    assert.ok(/^<theme-shell\s+wx:if="{{!accessBlocked}}"(?=[\s>])/.test(shells[0]) &&
      shells[0].includes('session-state="{{sessionState}}"') && shells[0].includes('bind:verify="onVerifySession"'),
      file + " 受限页面必须在身份变化后撤下内容，支持断线后的身份复核");
  assert.ok(/\bcreatePage\s*\(/.test(source(file + ".js")), file + " 未使用页面工厂");
}
for (const file of paths("js")) new vm.Script(source(file), { filename: file });
const { checkDependencies, checkComponents, checkFilters, resolve: resolveLocal } = require("./miniprogram-packages");
// 在没有 wx 与网络入口的上下文注册控制器，禁止加载开发者私有配置。
// 展开 include 后核对事件，覆盖通过工厂或对象展开混入的方法。
function checkBindings() {
  const modules = new Map();
  const controllers = new Map();
  let active;
  const context = vm.createContext({
    Page: options => controllers.set(active, options),
    Component: options => controllers.set(active, options.methods || {})
  });
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    assert.ok(files.includes(file) && !file.endsWith(".local.js"), "不允许加载 " + file);
    const mod = { exports: {} };
    modules.set(file, mod);
    const resolve = id => {
      assert.ok(id.startsWith(".") || id.startsWith("/"), "小程序依赖须为本地源码 " + id);
      const base = path.posix.normalize(id.startsWith("/") ? id.slice(1) : path.posix.join(path.posix.dirname(file), id));
      if (/\.local(?:\.js)?$/.test(base)) return null;
      return load(base.endsWith(".js") ? base : base + ".js");
    };
    const fn = new vm.Script("(function (require,module,exports){\n" + source(file) + "\n})", { filename: file });
    fn.runInContext(context)(resolve, mod, mod.exports);
    return mod.exports;
  }
  let bindings = 0, filterCalls = 0;
  for (const file of paths("wxml")) {
    active = file.slice(0, -5);
    if (!pages.includes(active) && !files.includes(active + ".js")) continue;
    load(active + ".js");
    const handlers = controllers.get(active);
    assert.ok(handlers, file + " 未注册页面或组件");
    const content = markup(file, [], true);
    const filters = Object.create(null);
    for (const [tag] of cleanMarkup(file).matchAll(/<wxs\s+[^>]+>/g)) {
      const name = tag.match(/\bmodule=["'](\w+)["']/)?.[1];
      const src = tag.match(/\bsrc=["']([^"']+)["']/)?.[1];
      assert.ok(name && src && !filters[name], file + " WXS 模块重复或未配置 " + name);
      filters[name] = load(resolveLocal(file, src));
    }
    filterCalls += checkFilters(file, markup(file), filters);
    checkComponents(file, content, { ...app.usingComponents, ...JSON.parse(source(active + ".json")).usingComponents });
    for (const [, handler] of content.matchAll(/\s(?:capture-)?(?:bind|catch):?[\w-]+\s*=\s*["']([\w$]+)["']/g)) {
      assert.equal(typeof handlers[handler], "function", file + " 事件未实现 " + handler);
      bindings++;
    }
    for (const [, url] of content.matchAll(/\sdata-url=["']\/([^"'?{]+)(?:\?[^"']*)?["']/g))
      assert.ok(registered.has(url), file + " 路由未注册 " + url);
    for (const [, url] of content.matchAll(/<image\b[^>]*?\ssrc=["']([^"'{}]+)["']/g)) {
      const icon = url.startsWith("/") ? url.slice(1) : path.posix.join(path.posix.dirname(file), url);
      if (!url.includes("://")) assert.ok(files.includes(icon), file + " 图片缺失 " + url);
    }
  }
  const tools = load("packages/staff/dashboard/tools.js").TOOLS;
  const navigation = load("constants/navigation.js");
  const graph = checkDependencies({
    app, files, source, registered, bytes: file => fs.statSync(path.join(root, file)).size,
    ...JSON.parse(JSON.stringify({ navigation, tools }))
  });
  return { ...graph, bindings, filterCalls };
}
const { sizes, dependencies, assets, bindings, filterCalls } = checkBindings();

const style = [...paths("wxss"), ...paths("wxml")].map(source).join("\n");
const tokens = new Set([...style.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
for (const [, key] of style.matchAll(/var\((--[\w-]+)\)/g)) assert.ok(tokens.has(key), "样式变量未定义 " + key);

const mainSourceBytes = sizes.main;

const tools = process.env.WECHAT_WCC_DIR || "/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec";
function compile(name, args, capture = false) {
  const bin = path.join(tools, name + (process.platform === "win32" ? ".exe" : ""));
  if (!fs.existsSync(bin)) throw new Error("请将 WECHAT_WCC_DIR 设为开发者工具中包含 wcc 和 wcsc 的目录");
  const result = spawnSync(bin, args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", capture ? "pipe" : "ignore", "pipe"] });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr.trim()) throw new Error(name + " 编译诊断 " + (result.stderr || result.status));
  return result.stdout;
}
compile("wcc", [...paths("wxml"), ...paths("wxs")].map(f => "./" + f));
// 不传 -pc 时只有第一个样式表是编译入口，其余只在被 @import 时使用。
const stylesheets = paths("wxss").map(f => "./" + f);
const compiled = compile("wcsc", ["-js", "-pc", String(stylesheets.length), ...stylesheets], true);
const chunks = compiled.split("=");
const generated = new Map();
for (let i = 0; i < chunks.length - 1; i += 2) generated.set(chunks[i], chunks[i + 1]);
for (const file of stylesheets) {
  const css = generated.get(file);
  assert.ok(css, file + " 未生成样式");
  if (/^\.\/(components\/|custom-tab-bar\/)/.test(file))
    assert.ok(!css.includes("Some selectors are not allowed"), file + " 组件样式含有不受支持的选择器");
}
console.log(JSON.stringify({
  pages: pages.length, js: paths("js").length, wxml: paths("wxml").length, wxss: paths("wxss").length,
  bindings, templates, filterCalls, dependencies, assetReferences: assets.length, mainSourceBytes, sourceBytes: sizes, compiler: "wcc + wcsc", diagnostics: 0
}));

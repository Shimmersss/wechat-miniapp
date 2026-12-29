#!/usr/bin/env node
/** 只提取调用及路由元数据，不执行业务处理器或网络请求；不能代替真实云端业务验证。 */
const fs = require("fs"),
  path = require("path"),
  vm = require("vm");
const root = path.resolve(__dirname, "..");

// 只解析 API 聚合入口的真实导出关系。这里的 require 仅返回文件名，不执行各域代码。
function apiEntries() {
  const entry = { exports: {} };
  vm.runInNewContext(fs.readFileSync("miniprogram/api/index.js", "utf8"), {
    module: entry,
    require(id) {
      const match = /^\.\/modules\/([a-zA-Z0-9_-]+)$/.exec(id);
      if (!match) throw Error("API 入口引用了未知模块 " + id);
      return match[1] + ".js";
    },
  });
  const aliases = new Map();
  for (const [name, file] of Object.entries(entry.exports)) {
    if (aliases.has(file)) throw Error("API 入口重复引用 " + file);
    aliases.set(file, name);
  }
  const files = fs.readdirSync("miniprogram/api/modules").filter(f => f.endsWith(".js"));
  for (const file of files) if (!aliases.has(file)) throw Error("API 入口未注册 " + file);
  for (const file of aliases.keys()) if (!files.includes(file)) throw Error("API 模块不存在 " + file);
  return files.map(file => ({ file, name: aliases.get(file) }));
}

function discover(backend = "cloud") {
  process.chdir(root);
  const methods = ["get", "post", "put", "patch", "delete"];
  const http = Object.fromEntries(
    methods.map((m) => [m, (url) => ({ method: m.toUpperCase(), path: url })]),
  );
  http.del = http.delete;
  const apis = [];
  for (const { file: f, name: domain } of apiEntries()) {
    const mod = { exports: {} };
    vm.runInNewContext(
      fs.readFileSync("miniprogram/api/modules/" + f, "utf8"),
      {
        module: mod,
        require(name) {
          if (name.endsWith("/channel")) return { getHeaderValue: () => "audit-channel" };
          if (name.endsWith("/events")) return { on() {} };
          if (name.endsWith("/auth")) return { getCachedUser: () => null };
          return { http };
        },
      },
    );
    for (const [name, fn] of Object.entries(mod.exports)) {
      try {
        const d = fn(":id", ":id", ":id");
        apis.push({
          module: domain,
          name,
          ...d,
        });
      } catch (e) {
        apis.push({ module: domain, name, error: e.message });
      }
    }
  }
  // 小程序同时支持两种后端：默认核对云函数路由，--backend vps 核对 VPS 直连路由。
  if (!["cloud", "vps"].includes(backend)) throw new Error("--backend 只能是 cloud 或 vps");
  const direct = backend === "vps";
  const text = fs.readFileSync("miniprogram/utils/request.js", "utf8");
  const mapSource = text.match(/const CLOUD_FUNCTIONS = (\{[\s\S]*?\});/);
  if (!mapSource || !text.includes("'/api/v1'")) throw new Error("无法识别小程序接口入口");
  const routes = [];
  const noop = new Proxy(
    function () {
      return noop;
    },
    { get: () => noop },
  );
  const modules = direct ? require("../vps/src/modules") : fs
    .readdirSync("cloudfunctions")
    .filter((f) => fs.existsSync("cloudfunctions/" + f + "/index.js"));
  for (const f of modules) {
    const ex = {};
    vm.runInNewContext(
      fs.readFileSync(direct && f === "auth" ? "vps/src/platform/auth.js" : "cloudfunctions/" + f + "/index.js", "utf8"),
      {
        exports: ex,
        process,
        Buffer,
        console,
        require(name) {
          if (name.endsWith("/gateway"))
            return {
              createHandler: (rs) => {
                routes.push(
                  ...rs.map(([method, p]) => ({ fn: f, method, path: p })),
                );
                return noop;
              },
            };
          if (name.endsWith("/roles"))
            return require(path.join(root, "miniprogram/constants/roles"));
          if (name.endsWith("/startup-timing")) return (x) => x;
          if (name === "node:crypto") return require(name);
          return noop;
        },
      },
    );
  }
  const map = direct ? {} : vm.runInNewContext("(" + mapSource[1] + ")");
  if (direct) {
    const registered = new Set();
    for (let index = 0; index < routes.length;) {
      const { method, path } = routes[index];
      const key = method + " " + path;
      if (registered.has(key)) routes.splice(index, 1);
      else {
        registered.add(key);
        index++;
      }
    }
  }
  function matches(pattern, p) {
    return (
      pattern.split("/").length === p.split("/").length &&
      pattern
        .split("/")
        .every((v, i) => v.startsWith(":") || v === p.split("/")[i])
    );
  }
  // 上传工具直接调用request，未经过api/modules；独立提取，避免只核对页面API包装器。
  const utilityRoutes = [
    ...text.matchAll(
      /(?<![\w.])request\(\{\s*url:\s*([^,]+),\s*method:\s*'([^']+)'/g,
    ),
  ].map((m) => ({
    module: "utils/request",
    method: m[2],
    path: vm.runInNewContext(m[1], {
      encodeURIComponent: () => ":id",
      intent: { uploadId: ":id" },
    }),
  }));
  for (const a of [...apis, ...utilityRoutes]) {
    const bits = a.path?.split("/").filter(Boolean) || [];
    const selected = map[bits.slice(0, 2).join("/")] || map[bits[0]];
    const route = routes.find(
      (r) => (direct || r.fn === selected) && r.method === a.method && matches(r.path, a.path),
    );
    a.fn = route?.fn || selected;
    a.covered = !!route;
  }

  const manifest = JSON.parse(fs.readFileSync("miniprogram/app.json"));
  const pagePaths = [
    ...manifest.pages,
    ...manifest.subPackages.flatMap((p) =>
      p.pages.map((x) => p.root + "/" + x),
    ),
  ];
  function dependencies(file, seen = new Set()) {
    if (seen.has(file) || !fs.existsSync(file)) return seen;
    seen.add(file);
    const source = fs.readFileSync(file, "utf8");
    for (const m of source.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
      let next = path.resolve(path.dirname(file), m[1]);
      if (!next.endsWith(".js")) next += ".js";
      if (
        next.endsWith("/api/index.js") ||
        next.endsWith("/config/cloud.local.js") ||
        next.endsWith("/config/vps.local.js") ||
        next.endsWith("/utils/request.js") ||
        !next.startsWith(path.join(root, "miniprogram"))
      )
        continue;
      dependencies(next, seen);
    }
    return seen;
  }
  function usage(files) {
    const uses = new Set(),
      dynamic = [];
    let uploads = false;
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8");
      for (const m of source.matchAll(
        /(?<![\w/])api\s*\.\s*(\w+)(?:\s*\.\s*(\w+))?/g,
      )) {
        if (m[2]) uses.add(m[1] + "." + m[2]);
        else {
          for (const a of apis.filter((a) => a.module === m[1]))
            uses.add(a.module + "." + a.name);
          dynamic.push({
            file: path.relative(root, file),
            domain: m[1],
            note: "domain reference conservatively includes all methods; actual selectors manually reviewed",
          });
        }
      }
      if (
        (/require\([^)]*utils\/request/.test(source) && /\bupload\s*\(/.test(source)) ||
        (/require\([^)]*utils\/media/.test(source) && /\bpickAndUpload\s*\(/.test(source))
      )
        uploads = true;
    }
    return { api: [...uses].sort(), dynamic, uploads };
  }
  const pages = pagePaths.map((p) => {
    const files = [...dependencies(path.join(root, "miniprogram", p + ".js"))],
      u = usage(files);
    return {
      page: p,
      demo: p.startsWith("packages/demo/"),
      direct: usage([path.join(root, "miniprogram", p + ".js")]).api,
      ...u,
      dependencies: files.map((f) => path.relative(root, f)),
      unknown: u.api.filter(
        (key) => !apis.some((a) => a.module + "." + a.name === key),
      ),
    };
  });
  const missing = [...apis, ...utilityRoutes].filter((a) => !a.covered),
    unknownPages = pages.filter((p) => p.unknown.length);
  const result = {
    summary: {
      pages: pages.length,
      demoPages: pages.filter((p) => p.demo).length,
      apiMethods: apis.length,
      utilityRoutes: utilityRoutes.length,
      [direct ? "vpsRoutes" : "cloudRoutes"]: routes.length,
      missing: missing.length,
      unknownPages: unknownPages.length,
    },
    apis,
    utilityRoutes,
    routes,
    pages,
    missing,
  };
  return result;
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--backend");
  const backend = at >= 0 ? args.splice(at, 2)[1] : "cloud";
  const result = discover(backend);
  const target = args[0];
  if (target) fs.writeFileSync(target, JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result.summary));
  if (result.missing.length) console.log(JSON.stringify(result.missing));
  if (result.summary.unknownPages)
    console.log(
      JSON.stringify(
        result.pages
          .filter((p) => p.unknown.length)
          .map((p) => ({ page: p.page, unknown: p.unknown })),
      ),
    );
  process.exitCode =
    result.missing.length || result.summary.unknownPages ? 1 : 0;
}
module.exports = { discover };

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { sources } = require("../../scripts/sync-cloudfunctions");
const { SHOP_BRANDS } = require("../../miniprogram/constants/shop-brands");
const { migrations, schemaDigest } = require("./schema");
const modules = require("./modules");
const { SetupError } = require("./config");

const root = path.resolve(__dirname, "../..");
const runtimePath = path.join(root, "vps/.runtime");
const cloudPath = path.join(root, "cloudfunctions");
const assets = path.join(root, "design-demos/brand-icons/images");
const assetNames = new Set(SHOP_BRANDS.map(({ key }) => key + ".png"));
const excluded = ["gateway.js", "sms-provider.js", "storage-provider.js", "startup-timing.js"];
const manifest = ".release.json";
const publicJs = name => name.endsWith(".js") && !name.startsWith(".") && !name.endsWith(".local.js");
const jsFiles = dir => fs.readdirSync(dir).filter(publicJs).map(name => path.join(dir, name));

function digestFiles(dir, files) {
  const hash = createHash("sha256");
  for (const file of [...new Set(files)].sort()) {
    const rel = path.relative(dir, file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() && !stat.isSymbolicLink()) throw Error("构建目录中存在非常规文件");
    const bytes = stat.isSymbolicLink() ? Buffer.from("link:" + fs.readlinkSync(file)) : fs.readFileSync(file);
    hash.update(JSON.stringify([rel, bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

// 仅列出参与构建的公开源码，禁止递归纳入 .env、本机配置、上传或扫描目录。
function sourceInfo() {
  const entries = migrations();
  // 路由核对也读取 api/modules 下的每个 JS 和上传入口。不要把本机脚本交给核对器执行。
  const api = path.join(root, "miniprogram/api/modules");
  const wrappers = fs.readdirSync(api).filter(name => name.endsWith(".js")).map(name => path.join(api, name));
  const shared = sources.filter(file => !excluded.includes(path.basename(file)));
  if (new Set(shared.map(file => path.basename(file))).size !== shared.length)
    throw new SetupError("共享源码存在同名文件，请核对 sync-cloudfunctions");
  const files = [
    ...[__dirname, path.join(__dirname, "platform"), path.join(__dirname, "backup")].flatMap(jsFiles),
    ...shared, ...wrappers,
    ...modules.filter(name => name !== "auth").flatMap(name => jsFiles(path.join(cloudPath, name))),
    ...entries.map(entry => entry.file),
    ...["scripts/sync-cloudfunctions.js", "scripts/audit-cloud-coverage.js", "miniprogram/app.json",
      "miniprogram/api/index.js", "miniprogram/utils/request.js", "vps/package.json", "vps/package-lock.json"]
      .map(name => path.join(root, name))
  ];
  if (files.some(file => !fs.lstatSync(file).isFile() || (file.endsWith(".js") && !publicJs(path.basename(file)))))
    throw new SetupError("构建输入包含本机配置或非常规文件，请核对共享代码和接口目录");
  for (const name of assetNames) {
    const file = path.join(assets, name);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
        !fs.readFileSync(file).subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
      throw new SetupError("商城分类插画缺失或格式错误，请核对 design-demos/brand-icons/images");
    files.push(file);
  }
  return { source: digestFiles(root, files), schema: schemaDigest(entries), migrations: entries.length, assets: assetNames.size };
}

function outputFiles(dir) {
  const files = [];
  const expected = new Set([...modules, "shared"]);
  if (!fs.lstatSync(dir).isDirectory()) throw Error("运行目录无效");
  for (const name of fs.readdirSync(dir)) {
    if (name === manifest) continue;
    const folder = path.join(dir, name);
    if (!expected.delete(name) || !fs.lstatSync(folder).isDirectory()) throw Error("运行目录包含未知模块");
    const names = fs.readdirSync(folder);
    const required = name === "shared"
      ? ["analytics-routes.json", "gateway.js", "storage-provider.js", "startup-timing.js"] : ["index.js", "shared"];
    if (required.some(file => !names.includes(file))) throw Error("运行目录缺少必要文件");
    for (const filename of names) {
      const file = path.join(folder, filename);
      const stat = fs.lstatSync(file);
      if (name !== "shared" && filename === "shared") {
        if (!stat.isSymbolicLink() || fs.readlinkSync(file) !== "../shared") throw Error("业务模块的共享目录无效");
      } else if (!stat.isFile() || (!publicJs(filename) && !(name === "shared" && filename === "analytics-routes.json"))) {
        throw Error("运行目录文件类型无效");
      }
      files.push(file);
    }
  }
  if (expected.size) throw Error("运行目录缺少模块");
  return files;
}

function outputDigest(dir) {
  return digestFiles(dir, outputFiles(dir));
}

// 旧目录允许来自上一版源码，但只能处置清单可核实的生成文件。核对时不加载旧代码。
function checkedOutput(dir) {
  const file = path.join(dir, manifest);
  if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) throw Error("缺少构建清单");
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  if (record?.version !== 1 ||
      ![record.routes, record.assets, record.migrations].every(n => Number.isSafeInteger(n) && n > 0) ||
      ![record.source, record.schema, record.output].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)))
    throw Error("构建清单格式无效");
  const files = outputFiles(dir);
  if (digestFiles(dir, files) !== record.output) throw Error("生成文件与清单不一致");
  return { record, files };
}

// 明确覆盖历史上重复注册的两组路由，其他冲突必须在构建阶段解决。
function routesFrom(dir) {
  // 构建和启动都预加载延迟调用的处理器。进程运行中准备下一版时不混用新文件。
  for (const module of ["shared", ...modules]) {
    for (const file of jsFiles(path.join(dir, module))) require(file);
  }
  const routes = new Map();
  const legacy = {
    "staff-stock": new Set(["GET /sales/lookup", "POST /sales/quote", "POST /sales-orders"]),
    agent: new Set(["POST /shop/orders", "GET /shop/requests", "GET /shop/requests/:id", "PATCH /shop/requests/:id/cancel",
      "GET /customer-requests", "GET /customer-requests/:id", "PATCH /customer-requests/:id/status"])
  };
  for (const name of modules) {
    const { main } = require(path.join(dir, name));
    if (!Array.isArray(main) || !main.length) throw Error("业务模块没有路由 " + name);
    for (const [method, endpoint, handler] of main) {
      const key = method + " " + endpoint;
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) || !endpoint.startsWith("/") ||
          typeof handler !== "function") throw Error("业务路由格式无效 " + name);
      if (routes.has(key)) {
        const owner = name === "agent" ? "customer" : "staff-sales";
        if (legacy[name]?.has(key) && routes.get(key).name === owner) continue;
        throw Error("业务路由重复 " + key);
      }
      routes.set(key, { method, endpoint, handler, name });
    }
  }
  return routes;
}

function verifyRelease(dir = runtimePath) {
  let record;
  try {
    record = checkedOutput(dir).record;
  } catch (cause) {
    throw new SetupError("VPS 运行文件缺失、已过期或被改动，请保留现场，在完整发布目录执行 npm --prefix vps run build", { cause });
  }
  let info;
  try { info = sourceInfo(); } catch (cause) {
    if (cause instanceof SetupError) throw cause;
    throw new SetupError("VPS 构建输入不可用，请核对源码、迁移、插画和文件权限", { cause });
  }
  if (record.schema !== info.schema || record.migrations !== info.migrations)
    throw new SetupError("VPS 构建后迁移文件有变化，请核对 migrate:status 并重新执行 npm --prefix vps run build");
  if (record.source !== info.source || record.assets !== info.assets)
    throw new SetupError("VPS 构建后源码、依赖清单或插画有变化，请执行 npm --prefix vps run build");
  return { ...info, routes: record.routes };
}

module.exports = {
  root, runtimePath, cloudPath, assets, assetNames, excluded, manifest,
  jsFiles, sourceInfo, outputDigest, checkedOutput, routesFrom, verifyRelease
};

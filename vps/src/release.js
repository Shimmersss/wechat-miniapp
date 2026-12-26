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
const jsFiles = dir => fs.readdirSync(dir).filter(name => name.endsWith(".js") && !name.startsWith(".") &&
  !name.endsWith(".local.js")).map(name => path.join(dir, name));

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
  const files = [
    ...jsFiles(__dirname), ...jsFiles(path.join(__dirname, "platform")),
    ...sources.filter(file => !excluded.includes(path.basename(file))),
    ...modules.filter(name => name !== "auth").flatMap(name => jsFiles(path.join(cloudPath, name))),
    ...entries.map(entry => entry.file),
    ...["scripts/sync-cloudfunctions.js", "miniprogram/app.json", "vps/package.json", "vps/package-lock.json"]
      .map(name => path.join(root, name))
  ];
  if (files.some(file => !fs.lstatSync(file).isFile() || file.endsWith(".local.js")))
    throw Error("构建输入包含本机配置或非常规文件");
  for (const name of assetNames) {
    const file = path.join(assets, name);
    if (!fs.lstatSync(file).isFile() ||
        !fs.readFileSync(file).subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
      throw Error("商城分类插画缺失或格式错误");
    files.push(file);
  }
  return { source: digestFiles(root, files), schema: schemaDigest(entries), migrations: entries.length, assets: assetNames.size };
}

function outputDigest(dir) {
  const files = [];
  const expected = new Set([...modules, "shared"]);
  if (!fs.lstatSync(dir).isDirectory()) throw Error("运行目录无效");
  for (const name of fs.readdirSync(dir)) {
    if (name === manifest) continue;
    const folder = path.join(dir, name);
    if (!expected.delete(name) || !fs.lstatSync(folder).isDirectory()) throw Error("运行目录包含未知模块");
    for (const filename of fs.readdirSync(folder)) {
      const file = path.join(folder, filename);
      const stat = fs.lstatSync(file);
      if (name !== "shared" && filename === "shared") {
        if (!stat.isSymbolicLink() || fs.readlinkSync(file) !== "../shared") throw Error("业务模块的共享目录无效");
      } else if (!stat.isFile() || (!filename.endsWith(".js") && filename !== "analytics-routes.json")) {
        throw Error("运行目录文件类型无效");
      }
      files.push(file);
    }
  }
  if (expected.size) throw Error("运行目录缺少模块");
  return digestFiles(dir, files);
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
  try {
    const file = path.join(dir, manifest);
    if (!fs.lstatSync(file).isFile()) throw Error("缺少构建清单");
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const info = sourceInfo();
    if (record.version !== 1 || !Number.isInteger(record.routes) || record.routes < 1 ||
        Object.keys(info).some(key => record[key] !== info[key]) || outputDigest(dir) !== record.output)
      throw Error("构建摘要不匹配");
    return { ...info, routes: record.routes };
  } catch (cause) {
    throw new SetupError("VPS 运行文件缺失、已过期或被改动，请执行 npm --prefix vps run build", { cause });
  }
}

module.exports = {
  root, runtimePath, cloudPath, assets, assetNames, excluded, manifest,
  jsFiles, sourceInfo, outputDigest, routesFrom, verifyRelease
};

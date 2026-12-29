#!/usr/bin/env node
/** 只编译本地中性副本，检查经微信编译器裁剪后的文件与实际注册的页面。不预览、不上传。 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { resolve, packageIndex } = require('./miniprogram-packages');
const root = path.resolve(__dirname, '..');
const ciVersion = '2.1.31';

function neutralCopy(project, backend) {
  assert.ok(['vps', 'cloud'].includes(backend));
  const config = JSON.parse(fs.readFileSync(path.join(root, 'project.config.json'), 'utf8'));
  assert.equal(config.appid, 'touristappid', '公开项目配置只能使用占位 AppID');
  assert.equal(config.miniprogramRoot, 'miniprogram/');
  fs.writeFileSync(path.join(project, 'project.config.json'), JSON.stringify(config));
  const source = path.join(root, 'miniprogram');
  const files = [];
  function visit(dir) {
    for (const item of fs.readdirSync(path.join(source, dir), { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name.endsWith('.local.js') || item.name === 'node_modules') continue;
      const name = path.posix.join(dir, item.name);
      assert.ok(!item.isSymbolicLink(), '不允许打包符号链接 ' + name);
      if (item.isDirectory()) visit(name);
      else if (item.isFile() && /\.(?:js|json|wxml|wxss|wxs|png|svg|webp|jpe?g|gif)$/.test(name)) {
        const dest = path.join(project, 'miniprogram', name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(source, name), dest);
        files.push(name);
      }
    }
  }
  visit('');
  const local = 'config/' + backend + '.local.js';
  fs.writeFileSync(path.join(project, 'miniprogram', local), "module.exports={httpBaseUrl:'https://stock.example.invalid'};\n");
  return files.concat(local);
}

function exercise(data, files, backend) {
  const names = Object.keys(data);
  const src = f => data[f].toString();
  const app = JSON.parse(src('app.json'));
  // 微信编译器会给分包路径补上尾斜杠。
  for (const pkg of app.subPackages || app.subpackages || []) pkg.root = pkg.root.replace(/\/$/, '');
  const bytes = file => Buffer.byteLength(data[file]);
  const { sizes } = packageIndex(app, names, bytes);
  const pages = new Set([...app.pages, ...(app.subPackages || app.subpackages || []).flatMap(pkg => pkg.pages.map(p => pkg.root + '/' + p))]);
  const missing = files.filter(name => !Object.hasOwn(data, name));
  assert.deepEqual(missing, [], '微信编译产物缺少文件 ' + missing.join('、'));
  assert.deepEqual(names.filter(n => n.endsWith('.local.js')), ['config/' + backend + '.local.js'], '产物网关配置与预期不同');

  // 使用编译产物的相对路径加载依赖，不给 Node 本地文件、网络或 wx 接口。模块在各页间共享。
  const cache = new Map();
  const controllers = new Map();
  let active = '';
  const context = vm.createContext({
    App: opts => controllers.set(active, opts),
    Page: opts => controllers.set(active, opts),
    Component: opts => controllers.set(active, opts.methods || {})
  });
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    assert.ok(Object.hasOwn(data, file), '编译模块缺失 ' + file);
    const mod = { exports: {} };
    cache.set(file, mod);
    const localRequire = id => {
      const name = resolve(file, id.endsWith('.js') ? id : id + '.js');
      if (file === 'config/index.js' && /^config\/(brand|cloud|vps)\.local\.js$/.test(name) && !Object.hasOwn(data, name)) return null;
      return load(name);
    };
    const previous = active;
    active = file.slice(0, -3);
    try {
      const script = new vm.Script('(function(require,module,exports){\n' + src(file) + '\n})', { filename: file });
      script.runInContext(context)(localRequire, mod, mod.exports);
      return mod.exports;
    } finally {
      active = previous;
    }
  }
  load('app.js');
  assert.equal(typeof controllers.get('app')?.onLaunch, 'function');
  const settings = load('config/index.js');
  assert.equal(settings.backend, backend);
  assert.equal(settings.gatewayBaseUrl, 'https://stock.example.invalid');
  // 校验微信编译后仍按需加载。逐域触发 getter，防止未在首页使用的模块被打包器误裁剪。
  load(app.pages[0] + '.js');
  const api = load('api/index.js');
  const domains = files.filter(name => /^api\/modules\/[^/]+\.js$/.test(name));
  assert.deepEqual(domains.filter(name => cache.has(name)), [], '首页注册阶段提前加载了业务模块');
  assert.equal(typeof api.shop?.units, 'function', '编译后缺少商城列表接口');
  assert.deepEqual(domains.filter(name => cache.has(name)), ['api/modules/shop.js'], '首次读取商城不应触发其他业务模块');
  const registered = new Set(Object.values(api));
  assert.equal(registered.size, domains.length, '编译后 API 入口与模块数量不符');
  for (const file of domains) {
    assert.ok(cache.has(file) && registered.has(cache.get(file).exports), '编译后 API 无法通过统一入口访问 ' + file);
  }
  const components = names.filter(name => name.endsWith('.json') && JSON.parse(src(name)).component).map(n => n.slice(0, -5));
  for (const entry of [...pages, ...components]) {
    load(entry + '.js');
    assert.ok(controllers.has(entry), '编译后没有注册 ' + entry);
  }
  const report = controllers.get('packages/staff/stats/index');
  for (const name of ['updateChart', 'loadSection', 'onExport'])
    assert.equal(typeof report?.[name], 'function', '编译后的报表缺少方法 ' + name);
  const vendor = load('packages/staff/inventory/vendor/jsbarcode-code128.js');
  assert.equal(vendor.patterns.length, 107);
  const license = fs.readFileSync(path.join(root, 'miniprogram/packages/staff/inventory/vendor/LICENSE-jsbarcode.txt'), 'utf8').trim();
  assert.equal(vendor.license, license);
  return { backend, compiledFiles: names.length, modulesLoaded: cache.size, pages: pages.size, components: components.length, compiledBytes: sizes };
}

function runIntegration(temp, data, testEnv) {
  const compiledRoot = path.join(temp, 'compiled');
  for (const [file, code] of Object.entries(data)) {
    if (!file.endsWith('.js')) continue;
    assert.equal(resolve('app.js', file), file);
    const dest = path.join(compiledRoot, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, code);
  }
  const result = require('node:child_process').spawnSync(process.execPath, ['--test', 'test/integration.test.js'], {
    cwd: path.join(root, 'vps'), stdio: 'inherit',
    env: { ...testEnv, TEST_MINIPROGRAM_ROOT: compiledRoot }
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, '编译后的 VPS 小程序联调未通过');
}

async function main() {
  const integration = process.argv.includes('--test-vps');
  const testEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), NODE_ENV: 'test' };
  // 编译器使用不带数据库连接的环境，账号只交给最后的联调子进程。
  for (const key of ['TEST_DATABASE_URL', 'TEST_MIGRATION_DATABASE_URL', 'TEST_MP4']) {
    if (integration && process.env[key]) testEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const key of Object.keys(process.env)) {
    if (/(^|_)DATABASE_URL$|^(PG[A-Z]+|WX_APP_ID|WX_APP_SECRET|MEDIA_SIGNING_KEY|ANALYTICS_HASH_KEY|MAINTENANCE_KEY|BACKUP_PASSPHRASE|BACKUP_MANIFEST_KEY)$/.test(key))
      delete process.env[key];
  }
  if (integration) require('../vps/src/backup/test-targets').targets(testEnv);
  const directory = process.env.MINIPROGRAM_CI_DIR || path.join(root, '.local/mini-ci');
  let ciPath;
  try {
    ciPath = require.resolve('miniprogram-ci/package.json', { paths: [path.resolve(directory)] });
  } catch {
    throw new Error('请运行 npm install --prefix .local/mini-ci --ignore-scripts --no-fund --no-audit miniprogram-ci@' + ciVersion);
  }
  assert.equal(require(ciPath).version, ciVersion, '请使用已验证的 miniprogram-ci 版本');
  const ci = require(path.dirname(ciPath));
  for (const backend of ['cloud', 'vps']) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-compile-'));
    try {
      const files = neutralCopy(temp, backend);
      const project = new ci.WebProject({ projectPath: temp });
      const data = await ci.getCompiledResult({
        project, threads: 3, desc: 'local', setting: { useProjectConfig: true }, onProgressUpdate() {}
      });
      console.log(JSON.stringify({ compiler: 'miniprogram-ci@' + ciVersion, ...exercise(data, files, backend) }));
      if (integration && backend === 'vps') runIntegration(temp, data, testEnv);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
}

module.exports = { exercise, neutralCopy };
if (require.main === module) {
  // 编译器的进程池会保持存活，等最后一行验收结果写完后再退出。
  main().then(() => process.stdout.write('', () => process.exit(0))).catch(err => {
    console.error(err.stack || err);
    process.exit(1);
  });
}

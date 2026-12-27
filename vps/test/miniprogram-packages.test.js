const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkDependencies, checkFilters, checkComponents, imageVariants, packageIndex } = require('../../scripts/miniprogram-packages');
const { neutralCopy } = require('../../scripts/check-miniprogram-package');

const app = {
  pages: ['home'],
  subPackages: [
    { root: 'staff', name: 'ops', pages: ['work'] },
    { root: 'shop', name: 'retail', pages: ['browse'] }
  ],
  preloadRule: { home: { packages: ['retail'] } }
};

function graph(code) {
  return checkDependencies({
    app, files: Object.keys(code), source: f => code[f], bytes: f => Buffer.byteLength(code[f])
  });
}

test('分包和预下载入口均按精确路径校验，包括藏在事件处理函数内的 require', () => {
  const modules = {
    'home.js': 'const data = require("./tools")',
    'staff/work.js': 'function onTap() { return require("../tools") }',
    'shop/browse.js': 'require("../tools.js")', 'tools.js': '',
    'staff/base.wxss': '@import "../colors.wxss";', 'colors.wxss': ''
  };
  const checked = graph(modules);
  assert.equal(checked.dependencies, 4);
  assert.equal(checked.sizes.staff, Buffer.byteLength(modules['staff/work.js'] + modules['staff/base.wxss']));
  assert.throws(() => graph({ ...modules, 'shop/browse.js': 'function load() { return require("../staff/work") }' }), /跨包/);
  assert.throws(() => graph({ ...modules, 'home.js': 'require("./staff/work")' }), /跨包/);
  assert.throws(() => graph({ ...modules, 'home.js': 'require("../tools")' }), /越界/);
  assert.throws(() => graph({ ...modules, 'home.js': 'require("./Tools")' }), /大小写/);
  assert.throws(() => graph({ ...modules, 'staff/work.js': 'module.exports = { ...require("../tools") }' }), /裁剪模块/);
  assert.throws(() => graph({ ...modules, 'home.wxss': '@import "./staff/base.wxss";' }), /跨包/);
  assert.throws(() => packageIndex({ ...app, preloadRule: { home: { packages: ['ops2'] } } }, [], () => 0), /预下载分包/);
  assert.throws(() => packageIndex(app, ['staff/photo.png'], () => 2 * 1024 * 1024), /staff.*2 MiB/);
});

test('主题图标遍历条件分支，嵌套三元表达式不将比较条件当作图片名', () => {
  const src = "/assets/{{item.key==='store'?'retail':item.key==='staff'?'staff':'guest'}}{{dark?'-light':''}}.svg";
  const variants = imageVariants(src);
  assert.deepEqual(variants, ['/assets/retail-light.svg', '/assets/retail.svg', '/assets/staff-light.svg',
    '/assets/staff.svg', '/assets/guest-light.svg', '/assets/guest.svg']);
  const images = Object.fromEntries(variants.map(file => [file.slice(1), '']));
  const markup = '<image src="' + src + '"/><image wx:if="{{a>1}}" src="/assets/retail.svg"/>';
  assert.equal(graph({ ...images, 'home.wxml': markup }).assets.length, 6);
  delete images['assets/guest-light.svg'];
  assert.throws(() => graph({ ...images, 'home.wxml': markup }), /guest-light\.svg/);
  assert.deepEqual(imageVariants("{{item.cover || '/assets/images/empty.png'}}"), ['/assets/images/empty.png']);
  assert.deepEqual(imageVariants('https://example.invalid/image.png'), []);
  assert.deepEqual(imageVariants('{{item.cover}}'), []);
});

test('WXML 组件、WXS 和模板资源在当前页面可用，禁止误用其他分包', () => {
  const text = '<scroll-view><page-meta/><theme-shell>{{ f.money(a) }}</theme-shell></scroll-view>';
  const usingComponents = { 'theme-shell': '/theme/index' };
  checkComponents('home', text, usingComponents);
  assert.throws(() => checkComponents('home', text, {}), /组件未注册 theme-shell/);
  assert.throws(() => checkFilters('home', text, { f: {} }), /f\.money/);
  assert.equal(checkFilters('home', text, { f: { money() {} } }), 1);
  assert.throws(() => graph({ 'home.json': JSON.stringify({ usingComponents }), 'theme/index.js': '',
    'theme/index.wxml': '', 'theme/index.json': '{}' }), /非组件/);
  assert.throws(() => graph({ 'home.wxml': '<wxs src="staff/date.wxs" module="f"/>', 'staff/date.wxs': '' }), /跨包/);
  assert.throws(() => graph({ 'home.wxml': '<include src="staff/cell.wxml"/>', 'staff/cell.wxml': '' }), /跨包/);
  assert.throws(() => graph({ 'staff/work.js': 'wx.disableAlertBeforeUnload?.()' }), /leave-guard/);
});

test('编译目录只使用指定后端的中性地址，私有项目与品牌配置不进入副本', t => {
  for (const backend of ['vps', 'cloud']) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-package-test-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const names = neutralCopy(temp, backend);
    assert.deepEqual(names.filter(n => n.endsWith('.local.js')), ['config/' + backend + '.local.js']);
    assert.equal(fs.existsSync(path.join(temp, 'project.private.config.json')), false);
    const cfg = require(path.join(temp, 'miniprogram/config/index.js'));
    assert.equal(cfg.gatewayBaseUrl, 'https://stock.example.invalid');
    assert.equal(cfg.backend, backend);
    assert.equal(cfg.brand.name, '数码门店');
  }
});

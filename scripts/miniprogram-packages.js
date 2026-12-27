/** 有些动态资源和跨包引用要到页面打开时才会报错，在本地编译前按原路径检查。 */
const assert = require('node:assert/strict');
const path = require('node:path').posix;
const privateConfig = new Set(['config/brand.local.js', 'config/cloud.local.js', 'config/vps.local.js']);
const nativeTags = new Set(('ad-custom aria-component camera channel-live channel-video checkbox-group cover-image cover-view ' +
  'editor functional-page-navigator keyboard-accessory live-player live-pusher match-media movable-area movable-view ' +
  'navigation-bar official-account open-container page-container page-meta picker-view picker-view-column radio-group ' +
  'rich-text root-portal scroll-view share-element sticky-header sticky-section swiper-item voip-room web-view ' +
  'draggable-sheet grid-builder grid-view list-builder list-view snapshot span sticky-nested-scroll').split(' '));

function resolve(file, target) {
  assert.ok(target && !target.includes('\\') && !target.startsWith('//'), file + ' 路径无效 ' + target);
  const resolved = target.startsWith('/') ? path.normalize(target.slice(1)) : path.join(path.dirname(file), target);
  assert.ok(!resolved.startsWith('../') && resolved !== '..', file + ' 路径越界 ' + target);
  return resolved;
}

function packageIndex(app, files, bytes) {
  const packages = app.subPackages || app.subpackages || [];
  const sizes = { main: 0 };
  for (const { root } of packages) {
    assert.ok(root && root === resolve('app.json', root) && !root.endsWith('/') && !Object.hasOwn(sizes, root), '无效或重复分包 ' + root);
    assert.ok(!packages.some(other => root.startsWith(other.root + '/')), '分包路径嵌套 ' + root);
    sizes[root] = 0;
  }
  const owner = file => packages.find(pkg => file.startsWith(pkg.root + '/'))?.root || 'main';
  for (const file of files) sizes[owner(file)] += bytes(file);
  for (const [name, size] of Object.entries(sizes))
    assert.ok(size < 2 * 1024 * 1024, name + ' 源文件已达 2 MiB，请检查并核对开发者工具的上传包分析');
  const pages = [...app.pages, ...packages.flatMap(pkg => pkg.pages.map(x => pkg.root + '/' + x))];
  for (const page of app.pages) assert.equal(owner(page), 'main', '主包页面注册在分包 ' + page);
  const names = new Set(packages.map(pkg => pkg.name || pkg.root));
  assert.equal(names.size, packages.length, '重复分包名');
  for (const [page, rule] of Object.entries(app.preloadRule || {})) {
    assert.ok(pages.includes(page), '预下载入口不存在 ' + page);
    for (const name of rule.packages) assert.ok(names.has(name) || name === '__APP__', '预下载分包不存在 ' + name);
  }
  return { owner, sizes };
}

// 展开如 ui-{{privacy ? 'hidden' : 'visible'}}{{dark ? '-light' : ''}}.svg。
// 数据字段拼接的路径由具体目录（导航、工具等）逐项核对。不要执行模板表达式。
function imageVariants(src) {
  if (/^(?:[a-z]+:|\/\/)/i.test(src)) return [];
  const expressions = [...src.matchAll(/\{\{([\s\S]*?)\}\}/g)];
  let variants = [src];
  for (const [token, expr] of expressions) {
    const choices = new Set([...expr.matchAll(/(?:[?:]|\|\|)\s*\(?\s*(['"])([^'"]*)\1/g)].map(m => m[2]));
    if (!choices.size) return [];
    assert.ok(variants.length * choices.size <= 128, '图片表达式分支过多 ' + src);
    variants = variants.flatMap(value => [...choices].map(choice => value.replace(token, () => choice)));
  }
  return variants.filter(value => /\.(?:svg|jpe?g|webp|png|gif)$/i.test(value) && !/^(?:[a-z]+:|\/\/)/i.test(value));
}

function checkGrid({ app, registered, navigation, tools, check }) {
  const { SHOP_TABS, STAFF_TABS } = navigation;
  assert.deepEqual(SHOP_TABS.map(tab => ({ pagePath: tab.path, text: tab.text })), app.tabBar.list.map(({ pagePath, text }) => ({ pagePath, text })), '顾客底栏与 app.json 不一致');
  for (const tabs of [SHOP_TABS, STAFF_TABS, tools]) {
    const keys = new Set();
    for (const item of tabs) {
      const page = item.path || item.url?.slice(1);
      assert.ok(registered.has(page), '入口页面未注册 ' + (page || item.key));
      const key = item.key || item.path;
      assert.ok(!keys.has(key), '重复入口 ' + key);
      keys.add(key);
      if (tabs === tools) check('packages/staff/dashboard/index.wxml', './tools/' + key + '.svg');
      else if (tabs === STAFF_TABS && key === 'pos') check('components/staff-tabbar/index.wxml', '/assets/icons/ui-plus-white.svg');
      else for (const suffix of ['', '-light', '-on', '-on-light'])
        check('app.json', '/assets/icons/ui-' + item.icon + suffix + '.svg');
    }
  }
}

function checkDependencies({ app, files, source, bytes, registered, navigation, tools }) {
  const { owner, sizes } = packageIndex(app, files, bytes);
  const all = new Set(files);
  const refs = new Set();
  const assets = new Set();
  function check(file, target) {
    const name = resolve(file, target);
    if (file === 'config/index.js' && privateConfig.has(name)) return;
    assert.ok(all.has(name) && !name.endsWith('.local.js'), file + ' 依赖缺失或大小写错误 ' + target);
    assert.ok(owner(name) === 'main' || owner(file) === owner(name), file + ' 不可跨包引用 ' + target);
    refs.add(file + ' -> ' + name);
    if (/\.(svg|jpe?g|webp|png|gif)$/i.test(name)) assets.add(name);
  }
  for (const file of files) {
    if (file.endsWith('.local.js')) continue;
    if (/\.(js|wxs)$/.test(file)) {
      const input = source(file).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      assert.ok(!/\.\.\.\s*require\s*\(/.test(input), file + ' 请先赋值再展开 require，避免微信打包时裁剪模块');
      if (file !== 'utils/leave-guard.js') assert.ok(!/\bwx\.(?:enable|disable)AlertBeforeUnload\b/.test(input), file + ' 离开提醒应通过 leave-guard 管理');
      for (const [, target] of input.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const suffix = file.endsWith('.wxs') ? '.wxs' : '.js';
        check(file, target.endsWith(suffix) ? target : target + suffix);
      }
    } else if (file.endsWith('.wxml')) {
      const input = source(file).replace(/<!--[\s\S]*?-->/g, '');
      for (const [, target] of input.matchAll(/<(?:import|include|wxs)\s+[^>]*?\bsrc\s*=\s*["']([^"']+)["']/g)) check(file, target);
      for (const [tag] of input.matchAll(/<(?:image|cover-image)(?=\s)(?:"[^"]*"|'[^']*'|[^>'"])*>/g)) {
        const src = tag.match(/\ssrc\s*=\s*(["'])([\s\S]*?)\1/)?.[2];
        if (src) for (const variant of imageVariants(src)) check(file, variant);
      }
    } else if (file.endsWith('.wxss')) {
      const input = source(file).replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [, target] of input.matchAll(/@import\s+['"]([^'"]+)['"]/g)) check(file, target);
      for (const [, target] of input.matchAll(/\burl\(\s*['"]?([^"')]+)['"]?\s*\)/g))
        if (!/^(?:[a-z]+:|\/\/)/i.test(target)) check(file, target.trim());
    } else if (file.endsWith('.json')) {
      const config = JSON.parse(source(file));
      for (const target of Object.values(config.usingComponents || {})) {
        if (target.startsWith('plugin://')) continue;
        for (const ext of ['js', 'json', 'wxml']) check(file, target + '.' + ext);
        assert.equal(JSON.parse(source(resolve(file, target + '.json'))).component, true, file + ' 引用了非组件 ' + target);
      }
    }
  }
  if (navigation) checkGrid({ app, registered, navigation, tools, check });
  return { sizes, dependencies: refs.size, assets: [...assets].sort() };
}

function checkComponents(file, input, usingComponents) {
  const clean = input.replace(/<!--[\s\S]*?-->|\{\{[\s\S]*?\}\}/g, '');
  for (const [, name] of clean.matchAll(/<([a-z][a-z0-9]*-[a-z0-9-]+)(?=[\s/>])/gi))
    assert.ok(nativeTags.has(name) || Object.hasOwn(usingComponents, name), file + ' 组件未注册 ' + name);
}

// WXS 的模块名属于当前模板，include 中调用它时应由引用方提供。
function checkFilters(file, input, exported) {
  let count = 0;
  for (const [, mod, fn] of input.matchAll(/\b([a-zA-Z_$][\w$]*)\.([a-zA-Z_$][\w$]*)\s*\(/g)) {
    assert.ok(Object.hasOwn(exported, mod) && Object.hasOwn(exported[mod], fn) && typeof exported[mod][fn] === 'function',
      file + ' WXS 函数未定义 ' + mod + '.' + fn);
    count++;
  }
  return count;
}

module.exports = { resolve, checkComponents, checkDependencies, checkFilters, imageVariants, packageIndex };

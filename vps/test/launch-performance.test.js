const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { openPage } = require('./page-driver');

test('枚举 API 不执行任何业务模块，商城首读只载入商城，随后所有域均可通过原入口访问', t => {
  const root = path.resolve(__dirname, '../../miniprogram');
  const directory = path.join(root, 'api/modules');
  const files = fs.readdirSync(directory).filter(f => f.endsWith('.js')).sort();
  const active = () => files.filter(f => require.cache[path.join(directory, f)]);
  // 独立的模块缓存，不读取开发者配置，不访问网络。
  const previous = Object.entries(require.cache).filter(([file]) => file.startsWith(root + path.sep));
  for (const [file] of previous) delete require.cache[file];
  t.after(() => {
    for (const file of Object.keys(require.cache)) if (file.startsWith(root + path.sep)) delete require.cache[file];
    Object.assign(require.cache, Object.fromEntries(previous));
  });
  require.cache[require.resolve('../../miniprogram/config/index')] = { loaded: true, exports: { storageKeys: {} } };
  const api = require('../../miniprogram/api/index');
  assert.equal(Object.keys(api).length, files.length);
  assert.deepEqual(active(), []);
  assert.equal(typeof api.shop.units, 'function');
  assert.deepEqual(active(), ['shop.js']);
  const entries = new Set(Object.values(api));
  assert.deepEqual(active(), files);
  assert.equal(entries.size, files.length);
  for (const file of files) assert.ok(entries.has(require.cache[path.join(directory, file)].exports), file);
});

test('从商城首次进入工作台时只订阅一次，切人、业务写入或网络变化使旧快照失效', async t => {
  const previous = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://launch.invalid';
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = previous;
  });
  let reads = 0;
  const reply = data => ({ statusCode: 200, json: () => ({ code: 0, data }) });
  const app = {
    async inject({ method, url }) {
      assert.equal(method, 'GET');
      if (url === '/api/v1/auth/me') return reply({ id: randomUUID(), role: 'boss' });
      if (url === '/api/v1/shop/units') return reply({ blocks: [], list: [], total: 0 });
      if (url === '/api/v1/staff/dashboard') {
        reads++;
        return reply({ day: '2026-12-27', asOf: '2026-12-27T08:00:00Z', counts: {} });
      }
      assert.fail('不应请求 ' + url);
    }
  };
  const d = await openPage(t, { app, token: randomUUID(), route: 'pages/shop/index' });
  assert.deepEqual(d.requests.map(row => row.url), ['/api/v1/shop/units']);
  d.page.onHide();
  let notify;
  d.wx.onNetworkStatusChange = fn => { notify = fn; };
  d.wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  await d.load('utils/network').start();
  const api = d.load('api/index'), events = d.load('utils/events');
  const on = t.mock.method(events, 'on');
  const first = api.dashboard;
  assert.equal(first, api.dashboard);
  assert.deepEqual(on.mock.calls.map(call => call.arguments[0]).sort(), ['auth:changed', 'business:changed', 'network:changed']);
  for (const reason of ['business:changed', 'network:changed', 'auth:changed']) {
    const snapshot = await api.dashboard.overview();
    assert.equal(await api.dashboard.todos(), snapshot);
    const n = reads;
    if (reason === 'auth:changed') d.load('utils/auth').saveSession({ user: { id: randomUUID(), role: 'boss' } });
    else if (reason === 'network:changed') {
      notify({ isConnected: false });
      notify({ isConnected: true });
    } else events.emit(reason);
    assert.notEqual(await api.dashboard.overview(), snapshot);
    assert.equal(reads, n + 1);
  }
  assert.equal(on.mock.callCount(), 3);
});

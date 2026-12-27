const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');
const { ROLE_PERMISSIONS, PERM } = require('../../miniprogram/constants/roles');
const { STATS } = require('../../miniprogram/constants/routes');
const { today } = require('../../miniprogram/utils/store-dates');

// 固定只读响应，用真实页面、权限和请求层验证请求先后及跨页 setData。无本机 API 或数据库依赖。
const id = i => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const manager = { id: id(3010), role: 'manager', storeId: id(3000), permissions: ROLE_PERMISSIONS.manager, visibleFields: ['cost'] };
const select = value => tap({ value });
const stock = i => ({
  id: id(i), status: 'in_stock', name: '平板 Air', ram: '8G', storage: '256G', color: '蓝色',
  ageDays: 500 - i, serialMasked: 'SN****' + i, identifierMode: 'serial', condition: 'used',
  retail: 3000, wholesale: 2700, cost: 2000, thumbUrl: 'x'.repeat(210), flags: { shareAgent: false }
});
const sale = i => ({
  id: id(i), orderId: id(i + 500), unitId: id(i + 1000), name: '平板 Air', seller: '销售员',
  payMethod: '微信', spec: '8G · 256G · 蓝色', no: 'SO' + id(i).replaceAll('-', ''),
  soldAt: today() + ' 10:00', returned: i === 0, archived: i === 1, serialMasked: 'SN****' + i,
  price: 3000, refunded: i === 0 ? 3000 : 0, net: i === 0 ? 0 : 3000, canOpenUnit: i !== 0
});
function paged(q, row) {
  const page = Number(q.page), pageSize = Number(q.pageSize || 20);
  const start = (page - 1) * pageSize;
  return { page, pageSize, total: 200, list: Array.from({ length: pageSize }, (_, i) => row(start + i)),
    summary: row === stock ? { inStock: 500 } : { gross: 600000, refund: 3000, net: 597000 } };
}
function response(url, q) {
  const day = today(), asOf = new Date().toISOString();
  switch (url) {
    case '/stats/insights': return {
      from: day, to: day, asOf, overview: { amount: 2000 }, visits: { bySource: {}, consultBySource: {} },
      comparison: { from: day, to: day }, breakdown: { list: [], total: 0 }, grain: 'day',
      trend: [{ from: day, to: day, amount: 2000 }], daily: []
    };
    case '/staff/dashboard': return { day, asOf, inventory: { inStock: 500, stockCost: 0, loanedOut: 10 }, counts: {} };
    case '/units': return paged(q, stock);
    case '/sales/register': return paged(q, sale);
    case '/stats/agent-earnings': return { summary: { net: 0 }, total: 41,
      list: Array.from({ length: 41 }, (_, i) => ({ agentId: id(i), agentName: '代理 ' + i, pending: i })) };
    default: throw new Error('未预期的请求 ' + url);
  }
}
const failed = Symbol('failed');
async function open(t, section, override = () => {}, actor = manager) {
  const origin = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://stats-render.invalid';
  t.after(() => {
    if (origin === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = origin;
  });
  const calls = [];
  const app = {
    async inject({ method, url, query }) {
      assert.equal(method, 'GET');
      const path = url.slice('/api/v1'.length);
      const q = Object.fromEntries(new URLSearchParams(query));
      calls.push({ path, ...q });
      const result = path === '/auth/me' ? actor : await override(path, q) ?? response(path, q);
      if (result === failed) return { statusCode: 503, json: () => ({ code: 503, message: '读取中断' }) };
      return { statusCode: 200, json: () => ({ code: 0, data: result }) };
    }
  };
  const driver = await openPage(t, { app, token: 'fixture', route: STATS.slice(1), query: { section }, privacy: true });
  return { ...driver, calls, count: path => calls.filter(c => c.path === path).length };
}

function observe(p, key) {
  const send = p.setData;
  const stats = { bytes: 0, rows: 0, replacements: 0 };
  p.setData = function (patch, done) {
    const encoded = JSON.stringify(patch);
    stats.bytes += Buffer.byteLength(encoded);
    for (const field of Object.keys(patch)) {
      if (field === key && patch[field].length) {
        stats.replacements++;
        stats.rows += patch[field].length;
      } else if (field.startsWith(key + '[')) stats.rows++;
    }
    return send.call(this, JSON.parse(encoded), done);
  };
  return stats;
}

test('直达库存独立于销售报表，缺少成本和工作台权限时保留可见数据', async t => {
  const actor = { ...manager, permissions: [PERM.STATS_VIEW, PERM.INVENTORY_VIEW], visibleFields: [] };
  const { page: p, calls } = await open(t, 'stock', path => path === '/stats/insights' ? failed : undefined, actor);
  assert.deepEqual(calls.map(c => c.path), ['/auth/me', '/units']);
  assert.equal(p.data.inventoryNow.inStock, 500);
  assert.equal(p.data.inventoryNow.stockCost, undefined);
  assert.equal(p.data.ageing.length, 10);
  await p.onSection(select('sales'));
  assert.ok(p.data.error);
  await p.onSection(select('stock'));
  assert.equal(p.data.stockError, '');
  assert.equal(p.data.ageing.length, 10);
  assert.equal(calls.at(-1).path, '/units');
});

test('库龄和逐台成交每次只下发新增行，保留序列号遮挡、零值、权限及设备状态', async t => {
  const { page: p, count } = await open(t, 'sales');
  const day = observe(p, 'salesUnits');
  await p.onToggleSalesDay();
  for (let i = 1; i < 10; i++) await p.onMoreSalesUnits();
  assert.equal(day.replacements, 1);
  assert.equal(day.rows, 200);
  assert.ok(day.bytes < 100000, '逐台成交重复传输了历史行');
  assert.equal(count('/sales/register'), 10);
  assert.equal(p.data.salesUnits[0].returned, true);
  assert.equal(p.data.salesUnits[0].net, 0);
  assert.equal(p.data.salesUnits[0].canOpenUnit, false);
  assert.equal(p.data.salesUnits[1].archived, true);
  assert.equal(p.data.salesUnits[199].orderId, sale(199).orderId);
  assert.equal(p.data.salesUnits[199].unitId, sale(199).unitId);
  assert.equal(p.data.salesUnits[199].serialMasked, sale(199).serialMasked);
  const age = observe(p, 'ageing');
  await p.onSection(select('stock'));
  for (let i = 1; i < 20; i++) await p.onMoreAgeing();
  assert.equal(age.replacements, 1);
  assert.equal(age.rows, 200);
  assert.ok(age.bytes < 55000, '库龄列表不应携带未展示的价格和缩略图');
  assert.equal(count('/units'), 20);
  assert.equal(count('/staff/dashboard'), 1);
  assert.equal(p.data.ageing[199].serialMasked, stock(199).serialMasked);
  assert.equal(p.data.ageing[199].identifierMode, 'serial');
  assert.equal(p.data.ageingMore, false);
  assert.equal(p.data.inventoryNow.stockCost, 0);
  assert.equal(p.data.privacy, true);
  assert.doesNotMatch(JSON.stringify(p.data.ageing), /cost|wholesale|thumbUrl|retail/);
});

test('迟到的销售报表不能重置库存页，切换库龄只使用最近条件并复用有效工作台快照', async t => {
  const delayed = Promise.withResolvers(), delayedAge = Promise.withResolvers();
  let hold = false;
  const { page: p, count } = await open(t, 'sales', async (url, q) => {
    if (hold && url === '/stats/insights') await delayed.promise;
    if (url === '/units' && q.ageingOver === '60') { await delayedAge.promise; return failed; }
  });
  hold = true;
  const old = p.refresh();
  await p.onSection(select('stock'));
  await p.onMoreAgeing();
  delayed.resolve();
  await old;
  assert.equal(p.data.ageing.length, 20);
  assert.equal(count('/units'), 2);
  const slow = p.onAgeChoice(tap({ days: 60 }));
  await p.onAgeChoice(tap({ days: 90 }));
  delayedAge.resolve();
  await slow;
  assert.equal(p.data.stockError, '');
  assert.equal(p.data.ageingDays, 90);
  assert.equal(p.data.ageing.length, 10);
  assert.equal(count('/staff/dashboard'), 1);
  await p.onSection(select('sales'));
  assert.equal(count('/stats/insights'), 3);
  assert.equal(p.data.loading, false);
});

test('库龄和逐台成交翻页失败原位重试，保留前页顺序且不跳页', async t => {
  const unavailable = new Set(['/sales/register', '/units']);
  const { page: p, calls } = await open(t, 'sales', (path, q) => {
    if (q.page === '2' && unavailable.delete(path)) return failed;
  });
  await p.onToggleSalesDay();
  await p.onMoreSalesUnits();
  assert.ok(p.data.salesError);
  assert.equal(p.data.salesUnits.length, 20);
  await Promise.all([p.onReloadSalesDay(), p.onReloadSalesDay()]);
  assert.equal(p.data.salesError, '');
  assert.deepEqual(p.data.salesUnits.map(row => row.id), Array.from({ length: 40 }, (_, i) => id(i)));
  await p.onSection(select('stock'));
  await p.onMoreAgeing();
  assert.ok(p.data.stockError);
  assert.equal(p.data.ageing.length, 10);
  await Promise.all([p.onRetryInventory(), p.onRetryInventory()]);
  assert.equal(p.data.stockError, '');
  assert.deepEqual(p.data.ageing.map(row => row.id), Array.from({ length: 20 }, (_, i) => id(i)));
  for (const path of ['/sales/register', '/units'])
    assert.deepEqual(calls.filter(c => c.path === path).map(c => c.page), ['1', '2', '2']);
});

test('逐台成交切换日期后丢弃旧分页，没有设备权限时不会新增设备入口', async t => {
  const slow = Promise.withResolvers(), day = '2025-01-02';
  const actor = { ...manager, permissions: [PERM.STATS_VIEW], visibleFields: [] };
  const { page: p, navigation } = await open(t, 'sales', async (path, q) => {
    if (path !== '/sales/register') return;
    if (q.page === '2') await slow.promise;
    const result = paged(q, sale);
    for (const row of result.list) {
      delete row.unitId;
      row.canOpenUnit = false;
      row.soldAt = q.from + ' 10:00';
    }
    return result;
  }, actor);
  await p.onToggleSalesDay();
  const old = p.onMoreSalesUnits();
  await p.onChangeSalesDay(tap({}, day));
  slow.resolve();
  await old;
  assert.equal(p.data.salesPage, 1);
  assert.equal(p.data.salesUnits.length, 20);
  assert.ok(p.data.salesUnits.every(row => row.soldAt.startsWith(day) && row.canOpenUnit === false && !row.unitId));
  p.onUnit(tap({ id: id(1) }));
  assert.equal(navigation.length, 0);
});

test('切到访客后不读隐藏的销售日明细，返回销售才按原日期刷新，代理列表按需追加', async t => {
  const { page: p, count } = await open(t, 'sales');
  await p.onToggleSalesDay();
  await p.onSection(select('visits'));
  p.onHide();
  await p.onShow();
  assert.equal(count('/sales/register'), 1);
  await p.onSection(select('sales'));
  assert.equal(count('/sales/register'), 2);
  assert.equal(p.data.salesOpen, true);
  await p.onSection(select('agent'));
  assert.equal(p.data.agentReport.list, undefined);
  assert.equal(p.data.agentRows.length, 8);
  const changes = observe(p, 'agentRows');
  p.onMoreAgents();
  p.onMoreAgents();
  assert.equal(changes.replacements, 0);
  assert.equal(changes.rows, 33);
  assert.equal(p.data.agentRows.length, 41);
  assert.equal(p.data.agentRows[40].agentId, id(40));
});

async function watchNetwork({ wx, load }) {
  let notify;
  wx.onNetworkStatusChange = listener => { notify = listener; };
  wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  await load('utils/network').start();
  return notify;
}

test('离线再恢复只复核当前库存，不采纳旧分页结果或触发导出', async t => {
  const slow = Promise.withResolvers();
  const driver = await open(t, 'stock', async (url, q) => {
    if (url === '/units' && q.page === '2') await slow.promise;
  });
  const { page: p, idle, calls } = driver;
  const notify = await watchNetwork(driver);
  const old = p.onMoreAgeing();
  calls.length = 0;
  notify({ isConnected: false });
  notify({ isConnected: true });
  await new Promise(resolve => setImmediate(resolve));
  slow.resolve();
  await old;
  await idle();
  assert.deepEqual(calls.map(c => c.path), ['/auth/me', '/staff/dashboard', '/units']);
  assert.equal(calls.at(-1).page, '1');
  assert.equal(p.data.ageing.length, 10);
  assert.equal(p.data.stockLoading, false);
});

test('断线时保留已读区间与日期草稿，重连核实身份后等用户关闭面板再读取', async t => {
  const driver = await open(t, 'sales');
  const { page: p, idle, calls } = driver;
  const notify = await watchNetwork(driver);
  p.onCalendar();
  p.onPreset(tap({ index: 1 }));
  const draft = p.data.draft;
  calls.length = 0;
  notify({ isConnected: false });
  await p.onApplyDates();
  assert.equal(p.data.range, 'day');
  assert.equal(p.data.panel, 'calendar');
  assert.equal(p.data.from, today());
  notify({ isConnected: true });
  await idle();
  assert.deepEqual(calls.map(c => c.path), ['/auth/me']);
  assert.deepEqual(p.data.draft, draft);
  await p.onClose();
  assert.deepEqual(calls.map(c => c.path), ['/auth/me', '/stats/insights']);
});

test('同一员工字段权限改变后隔离迟到库存，不能继续查询旧报表', async t => {
  const slow = Promise.withResolvers();
  const { page: p, load, calls } = await open(t, 'stock', async (url, q) => {
    if (url === '/units' && q.page === '2') await slow.promise;
  });
  const old = p.onMoreAgeing();
  const count = calls.length;
  load('utils/auth').saveSession({ token: 'reduced', user: { ...manager, visibleFields: [] } });
  slow.resolve();
  await old;
  await p.onRefreshInventory();
  await p.onSection(select('sales'));
  assert.equal(p.data.accessBlocked, true);
  assert.equal(p.data.privacy, true);
  assert.equal(p.data.ageing.length, 10);
  assert.equal(calls.length, count);
});

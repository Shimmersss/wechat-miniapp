const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');
const { ROLE_PERMISSIONS } = require('../../miniprogram/constants/roles');
const { encodeDeviceLabel } = require('../../miniprogram/utils/device-label-code');
const routes = require('../../miniprogram/constants/routes');

// 驱动页面与请求层，用固定的只读响应隔离 setData 的 JSON 开销。这里只量补丁，不计网络和手机渲染。
const id = i => '00000000-0000-4000-8000-0000ab' + String(i).padStart(6, '0');
const ids = rows => rows.map(row => row.id);
const item = i => ({
  id: id(i), name: '平板 Air', status: 'in_stock', priceVersion: 1, retail: 1000, wholesale: 900,
  storage: '256G', color: '蓝色', serialMasked: 'SN****' + i, identifierMode: 'serial',
  flags: { shareAgent: false }, thumbUrl: 'image-' + i
});
const stock = n => Array.from({ length: n }, (_, i) => item(i));
const operator = { id: id(3001), storeId: id(3002), role: 'manager', permissions: ROLE_PERMISSIONS.manager };
async function open(t, route, read) {
  const before = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://staff-render.invalid';
  t.after(() => {
    if (before === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = before;
  });
  const app = {
    async inject({ method, url, payload, query }) {
      let data;
      if (method === 'GET' && url === '/api/v1/auth/me') data = operator;
      else if (method === 'GET' && url === '/api/v1/sales/register') data = { list: [], total: 0 };
      else data = await read(method, url, payload, new URLSearchParams(query));
      return { statusCode: 200, json: () => ({ code: 0, data }) };
    }
  };
  return openPage(t, { route: route.slice(1), token: 'fixture', app });
}
function observe(page) {
  const send = page.setData;
  const result = { bytes: 0, calls: 0, keys: [] };
  page.setData = function (patch, done) {
    result.bytes += Buffer.byteLength(JSON.stringify(patch));
    result.calls++;
    result.keys.push(...Object.keys(patch));
    return send.call(this, patch, done);
  };
  return result;
}

test('库存跨页勾选百台只追加脱敏行，反向勾选、变更筛选、移除和撤销同步可见序号', async t => {
  let rows = stock(100);
  const { page: p } = await open(t, routes.INVENTORY, (method, url, payload, query) => {
    assert.equal(method, 'GET');
    assert.equal(url, '/api/v1/units');
    const start = (Number(query.get('page')) - 1) * 20;
    return { list: rows.slice(start, start + 20), total: rows.length };
  });
  await p.onStartPick();
  for (let i = 2; i <= 5; i++) await p.load(false);
  const measured = observe(p);
  for (let i = 99; i >= 0; i--) p.onItemTap(tap({ index: i, id: rows[i].id }));
  assert.equal(measured.calls, 100);
  assert.ok(measured.bytes < 60000, '百台勾选不应反复重传已选清单');
  assert.equal(measured.keys.filter(key => key === 'selectedRows').length, 1);
  assert.deepEqual(ids(p.data.selectedRows), ids(rows).reverse());
  assert.deepEqual(p.data.list.map(row => row.ordinal), rows.map((_, i) => 100 - i));
  assert.doesNotMatch(JSON.stringify(p.data.selectedRows), /wholesale|thumbUrl/);
  rows = [item(0), item(15), item(100), item(0)];
  await p.load(true);
  assert.equal(p.data.list.length, 3);
  assert.equal(p.data.batchText, '取消勾选 2 台');
  assert.equal(p.data.list[0].ordinal, 100);
  p.onReview();
  p.onRemoveSelected(tap({ id: id(15) }));
  assert.equal(p.data.list[0].ordinal, 99);
  assert.equal(p.data.list[1].ordinal, 0);
  assert.equal(p.data.batchText, '选入 1 台');
  p.onUndoSelected();
  assert.equal(p.data.list[0].ordinal, 100);
  assert.equal(p.data.list[1].ordinal, 85);
  p.onClosePanel();
  p.onSelectAll();
  assert.equal(p.data.selectedCount, 98);
  assert.equal(p.data.list[0].ordinal, 0);
  assert.equal(p.data.list[1].ordinal, 0);
  assert.equal(p.data.batchText, '选入 2 台');
  const beforeRefresh = measured.bytes;
  await p.load(true, true);
  assert.ok(measured.bytes - beforeRefresh < 300, '批量撤选后不应重发相同的卡片');
});

test('库存原位刷新不重发相同列表，图片续签、缺失字段、资格变化和顺序变更仍按最新数据', async t => {
  const rows = stock(20);
  Object.assign(rows[2], { battery: 0, lotId: 'batch', cost: 0, condition: 'new' });
  const { page: p } = await open(t, routes.INVENTORY, () => ({ list: rows, total: rows.length }));
  await p.onStartLabel();
  p.onItemTap(tap({ index: 1, id: id(1) }));
  const fresh = observe(p);
  await p.load(true, true);
  assert.ok(fresh.bytes < 500);
  rows[0].thumbUrl = 'signed-again';
  delete rows[1].wholesale;
  rows[2].flags.shareAgent = true;
  rows[3].status = 'sold';
  await p.load(true, true);
  assert.ok(fresh.keys.includes('list[0].thumbUrl'));
  assert.ok(!fresh.keys.includes('list'));
  assert.equal(p.data.list[0].thumbUrl, 'signed-again');
  assert.equal(p.data.list[1].wholesale, undefined);
  assert.equal(p.data.list[1].ordinal, 1);
  assert.equal(p.data.list[2].flags.shareAgent, true);
  assert.equal(p.data.list[2].battery, 0);
  assert.equal(p.data.list[2].cost, 0);
  assert.equal(p.data.list[2].sameLot, true);
  assert.equal(p.data.list[2].condition, 'new');
  assert.equal(p.data.list[3].status, 'sold');
  rows.reverse();
  await p.load(true, true);
  assert.deepEqual(ids(p.data.list), ids(rows));
  assert.equal(p.data.list[18].ordinal, 1);
  assert.equal(p.data.batchText, '选入 19 台');
});

test('库存扫码先回页面、先回识别结果或取消均只查一次，换员工后不消费原扫码', async t => {
  const queries = [];
  const d = await open(t, routes.INVENTORY, (method, url, body, query) => {
    assert.equal(method, 'GET');
    assert.equal(url, '/api/v1/units');
    queries.push(query.get('keyword') || '');
    return { list: [item(1)], total: 1 };
  });
  const p = d.page;
  let scanner;
  d.wx.scanCode = options => { scanner = options; };
  for (const mode of ['showFirst', 'scanFirst', 'cancel', 'switch']) {
    queries.length = 0;
    const capture = p.onScan();
    p.onHide();
    const showFirst = mode === 'showFirst' || mode === 'cancel';
    if (showFirst) await p.onShow();
    await d.idle();
    assert.equal(queries.length, 0);
    if (mode === 'cancel') scanner.fail({ errMsg: 'scanCode:fail cancel' });
    else scanner.success({ result: encodeDeviceLabel(id(showFirst ? 1 : 2)) });
    await capture;
    if (mode === 'switch') d.load('utils/auth').saveSession({ token: 'other', user: { ...operator, id: id(3005) } });
    if (!showFirst) await p.onShow();
    await d.idle();
    assert.deepEqual(queries, mode === 'switch' ? [] : [id(mode === 'showFirst' ? 1 : 2)]);
  }
  assert.ok(p.data.accessBlocked);
});

test('离线扫码后改为手动输入，重连核验身份后只查最新条件', async t => {
  const queries = [];
  const d = await open(t, routes.INVENTORY, (method, url, body, query) => {
    assert.equal(method, 'GET');
    assert.equal(url, '/api/v1/units');
    queries.push(query.get('keyword'));
    return { list: [item(1)], total: 1 };
  });
  let notify;
  d.wx.onNetworkStatusChange = listener => { notify = listener; };
  d.wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  d.wx.scanCode = options => options.success({ result: encodeDeviceLabel(id(8)) });
  await d.load('utils/network').start();
  queries.length = 0;
  notify({ isConnected: false });
  await d.page.onScan();
  assert.deepEqual(queries, []);
  d.page.onKeyword(tap({}, '新条件'));
  notify({ isConnected: true });
  await d.idle();
  assert.deepEqual(queries, ['新条件']);
  assert.equal(d.page.data.keyword, '新条件');
});

// 只推进输入延时和原生扫码等待，不依赖主机调度速度。显示、隐藏和重连均走 createPage。
async function searchSession(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queries = [], cameras = [];
  const d = await open(t, routes.INVENTORY, (method, url, body, query) => {
    assert.equal(method, 'GET');
    assert.equal(url, '/api/v1/units');
    queries.push(query.get('keyword') || '');
    return { list: [item(1)], total: 1 };
  });
  queries.length = 0;
  d.wx.scanCode = options => cameras.push(options);
  async function advance(ms = 2000) {
    t.mock.timers.tick(ms);
    await d.idle();
  }
  return { d, p: d.page, cameras, queries, advance };
}

test('库存待查输入隐藏后暂停，恢复时仅查询一次，权限变化后不借用新身份查询旧词', async t => {
  const { d, p, queries, advance } = await searchSession(t);
  p.onKeyword(tap({}, '临时输入'));
  p.onHide();
  await advance();
  assert.deepEqual(queries, []);
  await p.onShow();
  await advance();
  assert.deepEqual(queries, ['临时输入']);
  p.onKeyword(tap({}, '原身份条件'));
  p.onHide();
  d.load('utils/auth').saveSession({ token: 'other', user: { ...operator, id: id(3010) } });
  await advance();
  await p.onShow();
  await p.load(true);
  await advance();
  assert.ok(p.data.accessBlocked);
  assert.deepEqual(queries, ['临时输入']);
});

test('隐藏与断线交叠的待查输入只在身份复核成功后发送一次', async t => {
  const { d, p, queries, advance } = await searchSession(t);
  let notify;
  d.wx.onNetworkStatusChange = listener => { notify = listener; };
  d.wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  await d.load('utils/network').start();
  d.requests.length = 0;
  p.onKeyword(tap({}, '需要复核'));
  p.onHide();
  notify({ isConnected: false });
  await p.onShow();
  await advance();
  assert.deepEqual(queries, []);
  notify({ isConnected: true });
  await d.idle();
  await advance();
  assert.deepEqual(d.requests.map(r => r.url), ['/api/v1/auth/me', '/api/v1/units']);
  assert.deepEqual(queries, ['需要复核']);
});

test('输入后立即扫码只发最新条件，扫码取消会补查原输入', async t => {
  const { p, cameras, queries, advance } = await searchSession(t);
  for (const mode of ['scan', 'cancelBeforeShow', 'cancelAfterShow']) {
    queries.length = 0;
    p.onKeyword(tap({}, '原输入'));
    const capture = p.onScan();
    p.onHide();
    await advance();
    assert.deepEqual(queries, []);
    if (mode !== 'cancelBeforeShow') await p.onShow();
    if (mode === 'scan') cameras.at(-1).success({ result: encodeDeviceLabel(id(3)) });
    else cameras.at(-1).fail({ errMsg: 'scanCode:fail cancel' });
    await capture;
    if (mode === 'cancelBeforeShow') await p.onShow();
    await advance();
    assert.deepEqual(queries, [mode === 'scan' ? id(3) : '原输入']);
    assert.equal(p.data.loading, false);
  }
});

test('返回页面后新输入、手动刷新、筛选与清空都使先前相机回调失效', async t => {
  const { p, cameras, queries, advance } = await searchSession(t);
  for (const change of [
    () => p.onKeyword(tap({}, '手输')),
    () => p.onPullDownRefresh(),
    () => p.onFilterTap(tap({ value: 'in_stock' })),
    () => p.onSort(tap({}, 1)),
    () => p.onClearFilters()
  ]) {
    queries.length = 0;
    const capture = p.onScan();
    p.onHide();
    await p.onShow();
    await change();
    const keyword = p.data.keyword;
    cameras.at(-1).success({ result: encodeDeviceLabel(id(9)) });
    await capture;
    await advance();
    assert.equal(p.data.keyword, keyword);
    assert.deepEqual(queries, [keyword]);
  }
});

test('相机未回调时恢复待查输入并允许再扫，旧回调不能取消第二次扫码', async t => {
  const { p, cameras, queries, advance } = await searchSession(t);
  p.onKeyword(tap({}, '原输入'));
  const lost = p.onScan();
  await p.onScan();
  assert.equal(cameras.length, 1);
  p.onHide();
  await p.onShow();
  await advance();
  assert.deepEqual(queries, ['原输入']);
  assert.equal(p.data.loading, false);
  const retry = p.onScan();
  assert.equal(cameras.length, 2);
  cameras[0].success({ result: encodeDeviceLabel(id(10)) });
  await lost;
  cameras[1].success({ result: encodeDeviceLabel(id(11)) });
  await retry;
  await advance();
  assert.deepEqual(queries, ['原输入', id(11)]);
});

test('扫码没有触发页面隐藏时先恢复待查输入，迟到的有效结果仍能生效', async t => {
  const { p, cameras, queries, advance } = await searchSession(t);
  p.onKeyword(tap({}, '手输'));
  const capture = p.onScan();
  await advance(400);
  assert.deepEqual(queries, []);
  await advance();
  assert.deepEqual(queries, ['手输']);
  cameras[0].success({ result: encodeDeviceLabel(id(12)) });
  await capture;
  await advance();
  assert.deepEqual(queries, ['手输', id(12)]);
  p.onKeyword(tap({}, '继续搜索'));
  p.onOpenFilter();
  await advance();
  assert.deepEqual(queries, ['手输', id(12)]);
  await p.onClosePanel();
  await advance();
  assert.deepEqual(queries, ['手输', id(12), '继续搜索']);
});

function quote(items) {
  const lines = items.map(row => ({ ...row, price: Number(row.price || 1000), basePrice: 1000, changed: !!row.price }));
  return { items: lines, total: lines.reduce((sum, row) => sum + row.price, 0),
    changeCount: lines.filter(row => row.changed).length, reviewVersion: 'review' };
}

test('连续扫码百台只发新增行和核价差异，仍逐单完整核价，合计不变的逐台变价也须中止收款', async t => {
  const rows = stock(100);
  let step = 0, reprice = false;
  const d = await open(t, routes.POS, (method, url, payload) => {
    assert.equal(method, 'POST');
    if (url === '/api/v1/sales/scan') {
      assert.deepEqual(payload.codes, [rows[step].id]);
      return { list: [{ unit: rows[step], position: 1, state: 'matched' }] };
    }
    assert.equal(url, '/api/v1/sales/checkout');
    assert.deepEqual(payload.items.map(entry => entry.unitId), ids(rows.slice(0, step + 1)));
    const result = quote(payload.items);
    if (reprice) {
      result.items[0].price += 10;
      result.items[1].price -= 10;
    }
    return result;
  });
  const p = d.page;
  const scans = observe(p);
  d.wx.scanCode = options => options.success({ result: encodeDeviceLabel(rows[step].id) });
  for (; step < 100; step++) {
    await p.onScan();
    assert.equal(p.data.cart[step].quoted, 1000);
    assert.equal(p.data.total, (step + 1) * 1000);
  }
  assert.equal(d.requests.filter(r => r.url.endsWith('/sales/checkout')).length, 100);
  assert.equal(scans.keys.filter(key => key === 'cart').length, 1);
  assert.ok(scans.calls <= 700 && scans.bytes < 90000, '连续加购不得重复传输整车或无变化的字段');
  assert.equal(p.data.quote.reviewVersion, undefined);
  const edit = observe(p);
  p.onEdit(tap({ id: id(77) }));
  p.onPrice(tap({}, '990'));
  await p.onApplyPrice();
  assert.ok(edit.bytes < 2000);
  assert.equal(p.data.cart[77].quoted, 990);
  assert.equal(p.data.total, 99990);
  reprice = true;
  p.onToPay();
  await p.onCheckout();
  assert.equal(p.data.total, 99990);
  assert.equal(p.data.cart[0].quoted, 1010);
  assert.equal(p.data.cart[1].quoted, 990);
  assert.ok(p.data.showLines);
  assert.match(p.data.warning, /重新核价/);
  assert.equal(d.modals.length, 0);
  assert.equal(p.data.pending, null);
  assert.ok(!d.requests.some(r => r.url.endsWith('/sales-orders')));
  assert.ok(!edit.keys.includes('cart'));
});

test('刷新保留未变金额，但权限字段和不可售状态消失后不会残留原行数据', async t => {
  const rows = stock(3);
  const { page: p } = await open(t, routes.POS, (method, url, payload) => {
    if (url.endsWith('/sales/candidates')) return { list: rows };
    assert.equal(url, '/api/v1/sales/checkout');
    return quote(payload.items);
  });
  await p.addUnits(ids(rows));
  const measured = observe(p);
  await p.onRefresh();
  assert.ok(!measured.keys.some(k => k.startsWith('cart')));
  const held = rows.pop();
  await p.onRefresh();
  assert.equal(p.data.cart[2].unavailable, true);
  assert.equal(p.data.quote, null);
  rows.push(held);
  delete rows[1].wholesale;
  await p.onRefresh();
  assert.equal(p.data.cart[2].unavailable, undefined);
  assert.equal(p.data.cart[1].wholesale, undefined);
  assert.equal(p.data.cart[1].quoted, 1000);
  assert.equal(p.data.blockedCount, 0);
  assert.equal(p.data.total, 3000);
});

test('同一台两次改价，晚回的旧核价不能覆盖最新金额和状态', async t => {
  const rows = stock(2);
  const slow = Promise.withResolvers();
  const { page: p } = await open(t, routes.POS, async (method, url, payload) => {
    if (url.endsWith('/sales/candidates')) return { list: rows };
    assert.equal(url, '/api/v1/sales/checkout');
    if (payload.items[0].price === '880') await slow.promise;
    return quote(payload.items);
  });
  await p.addUnits(ids(rows));
  function edit(value) {
    p.onEdit(tap({ id: id(0) }));
    p.onPrice(tap({}, value));
    return p.onApplyPrice();
  }
  const first = edit('880');
  try {
    assert.equal(p.data.total, null);
    assert.ok(p.data.quoting);
    await edit('920');
  } finally { slow.resolve(); }
  await first;
  assert.equal(p.data.cart[0].price, '920');
  assert.equal(p.data.cart[0].quoted, 920);
  assert.equal(p.data.total, 1920);
  assert.equal(p.data.quoting, false);
});

for (const batch of [false, true]) {
  test((batch ? '整单' : '单台') + '切换渠道后核价中断，重试遇到变价不引用原渠道金额', async t => {
    const rows = stock(batch ? 2 : 1);
    let replies = 0;
    const d = await open(t, routes.POS, (method, url, payload) => {
      if (url.endsWith('/sales/candidates')) return { list: rows };
      assert.equal(url, '/api/v1/sales/checkout');
      replies++;
      if (replies === 2) return { items: [] };
      const items = payload.items.map((row, i) => {
        const price = rows[i][row.channel];
        return { ...row, price, basePrice: price, changed: false };
      });
      return { reviewVersion: 'review', items, total: items.reduce((sum, row) => sum + row.price, 0) };
    });
    const p = d.page;
    const channel = tap({ channel: 'wholesale' });
    await p.addUnits(ids(rows));
    assert.equal(p.data.cart[0].quoted, 1000);
    if (batch) {
      p.onPriceOptions();
      const update = p.onAllPrices(channel);
      d.confirm();
      await update;
    } else {
      p.onEdit(tap({ id: id(0) }));
      p.onChannel(channel);
      await p.onApplyPrice();
    }
    assert.equal(p.data.quote, null);
    assert.equal(p.data.total, null);
    Object.assign(rows[0], { priceVersion: 2, wholesale: 880 });
    await p.onRefresh();
    assert.equal(p.data.cart[0].quoted, 880);
    assert.equal(p.data.cart[0].previousPrice, null);
    assert.equal(p.data.quote.repriced, 0);
    assert.equal(p.data.priorTotal, null);
  });
}

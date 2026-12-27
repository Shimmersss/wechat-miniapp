const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openPage, tap } = require('./page-driver');
const routes = require('../../miniprogram/constants/routes');
const { ROLE_PERMISSIONS, PERM } = require('../../miniprogram/constants/roles');
const { encodeDeviceLabel } = require('../../miniprogram/utils/device-label-code');
const { encodeTicket } = require('../../miniprogram/packages/staff/sales/ticket-code');

// 只用固定的本地 GET 响应，真实页面、权限守卫、扫码、请求层和 setData 路径都由页面宿主执行。
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const operator = { id: id(400), storeId: id(401), role: 'manager', permissions: ROLE_PERMISSIONS.manager };
const order = n => ({
  id: id(n), orderId: id(n), no: 'SO' + id(n).replaceAll('-', ''), name: '平板', spec: '256G · 蓝色',
  status: 'paid', seller: '销售员', payMethod: '微信', soldAt: '2026-12-01 10:00',
  price: 3000, refunded: 0, net: 3000, unitId: id(500 + n), serialMasked: 'SN****' + n, canOpenUnit: true
});
const ticket = encodeTicket(order(8).no);
const sticker = encodeDeviceLabel(id(1234));

async function open(t, route = routes.SALES_LIST, user = operator) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://sales-render.invalid';
  t.after(() => {
    if (old === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = old;
  });
  const state = {
    list: Array.from({ length: 120 }, (_, i) => order(i)),
    summary: { qty: 120, returned: 0, gross: 360000, refund: 0, net: 360000 },
    counts: { all: 120, paid: 120 }, fail: 0
  };
  const queries = [], camera = [];
  const reply = data => ({ statusCode: 200, json: () => ({ code: 0, data: structuredClone(data) }) });
  const app = {
    async inject({ method, url, query }) {
      assert.equal(method, 'GET');
      if (url === '/api/v1/auth/me') return reply(user);
      if (url === '/api/v1/sales-orders/sellers') return reply([{ id: id(12), name: '员工' }, { id: id(13), name: '员工' }]);
      assert.equal(url, '/api/v1/sales/register');
      const params = Object.fromEntries(new URLSearchParams(query));
      queries.push(params);
      const page = Number(params.page), pageSize = Number(params.pageSize);
      if (state.fail === page) return { statusCode: 503, json: () => ({ code: 503, message: '暂时无法读取' }) };
      return reply({ list: state.list.slice((page - 1) * pageSize, page * pageSize), total: state.list.length,
        summary: state.summary, counts: state.counts, page, pageSize });
    }
  };
  const d = await openPage(t, { app, route: route.slice(1), token: 'fixture', platform: { scanCode: options => camera.push(options) } });
  const changes = [], send = d.page.setData;
  d.page.setData = function (patch, done) {
    changes.push(structuredClone(patch));
    return send.call(this, patch, done);
  };
  const bytes = () => changes.reduce((sum, patch) => sum + Buffer.byteLength(JSON.stringify(patch)), 0);
  const advance = async (ms = 2000) => { t.mock.timers.tick(ms); await d.idle(); };
  queries.length = 0;
  return { ...d, state, queries, camera, changes, bytes, advance };
}

for (const route of [routes.SALES_LIST, routes.SALES_UNITS]) {
  test(route + ' 返回时复核 100 行，未变不重绘，金额、缺失字段及重新排序仍以服务端为准', async t => {
    const { page, state, queries, changes, bytes } = await open(t, route);
    for (let i = 1; i < 5; i++) await page.onReachBottom();
    assert.equal(page.data.list.length, 100);
    assert.ok(!changes.some(patch => 'list' in patch));
    page.togglePrivacy();
    changes.length = 0;
    queries.length = 0;
    page.onHide();
    await page.onShow();
    assert.deepEqual(queries.map(q => [q.page, q.pageSize]), [['1', '100']]);
    assert.ok(bytes() < 128 && changes.length <= 2);
    assert.equal(page.data.privacy, true);
    state.list[33].refunded = 19.95;
    state.list[33].net = 2980.05;
    delete state.list[17].serialMasked;
    state.summary = { ...state.summary, refund: 19.95, net: 359980.05 };
    state.counts = { all: 120, paid: 119, partially_refunded: 1 };
    await page.onPullDownRefresh();
    assert.ok(changes.some(patch => patch['list[33].net'] === 2980.05 && patch['list[17]']));
    assert.ok(!changes.some(patch => 'list' in patch));
    assert.ok(!('serialMasked' in page.data.list[17]));
    assert.deepEqual(page.data.summary, state.summary);
    assert.deepEqual(page.data.counts, state.counts);
    [state.list[0], state.list[80]] = [state.list[80], state.list[0]];
    await page.onPullDownRefresh();
    assert.deepEqual(page.data.list.map(row => row.id), state.list.slice(0, 100).map(row => row.id));
    state.list.splice(8);
    await page.onPullDownRefresh();
    assert.equal(page.data.list.length, 8);
    assert.equal(page.data.page, 1);
    assert.equal(page.data.hasMore, false);
  });

  test(route + ' 输入后立即扫码，两种返回顺序和取消均只查一次，不暴露扫描原值', async t => {
    const { page, queries, camera, advance, changes, navigation, copied } = await open(t, route);
    for (const mode of ['showFirst', 'resultFirst', 'cancelFirst', 'cancelLast']) {
      queries.length = 0;
      page.onInput(tap({}, '待查输入'));
      const capture = page.onScan();
      page.onHide();
      await advance();
      const showFirst = mode === 'showFirst' || mode === 'cancelLast';
      if (showFirst) await page.onShow();
      assert.equal(queries.length, 0);
      const cancel = mode.startsWith('cancel');
      if (cancel) camera.at(-1).fail({ errMsg: 'scanCode:fail cancel' });
      else camera.at(-1).success({ result: sticker });
      await capture;
      if (!showFirst) {
        assert.equal(queries.length, 0);
        await page.onShow();
      }
      await advance();
      assert.deepEqual(queries.map(q => q.keyword), [cancel ? '待查输入' : id(1234)]);
      assert.equal(page.data.scanned, !cancel);
      assert.equal(page.data.loading, false);
    }
    assert.ok(!JSON.stringify(changes).includes(sticker));
    assert.ok(!JSON.stringify(page.data).includes(id(1234)));
    assert.deepEqual(navigation, []);
    assert.deepEqual(copied, []);
  });
}

test('扫描小票只在可见时跳转一次，原单编号不用于列表检索', async t => {
  const { page, queries, camera, navigation, advance } = await open(t);
  for (const showFirst of [false, true]) {
    const capture = page.onScan();
    page.onHide();
    if (showFirst) await page.onShow();
    camera.at(-1).success({ result: ticket });
    await capture;
    if (!showFirst) {
      assert.deepEqual(navigation, []);
      await page.onShow();
    }
    await advance();
    assert.deepEqual(navigation.splice(0), [routes.SALES_DETAIL + '?id=' + id(8)]);
    assert.deepEqual(queries, []);
  }
});

test('先回页面后改词、切换口径或清空筛选，旧相机回调不能改条件或打开小票', async t => {
  const { page, queries, camera, navigation, advance } = await open(t);
  for (const change of [
    () => page.onInput(tap({}, '后来输入')),
    () => page.onMode(tap({ mode: 'events' })),
    () => page.onStatus(tap({ key: 'return' })),
    () => page.onClearAll()
  ]) {
    queries.length = 0;
    const capture = page.onScan();
    page.onHide();
    await page.onShow();
    await change();
    const keyword = page.data.keyword;
    camera.at(-1).success({ result: keyword ? sticker : ticket });
    await capture;
    await advance();
    assert.deepEqual(queries.map(q => q.keyword || ''), [keyword]);
    assert.equal(page.data.keyword, keyword);
    assert.deepEqual(navigation, []);
  }
});

test('未收到相机回调时恢复原输入并允许重扫，迟到的首次回调不影响新扫描', async t => {
  const { page, queries, camera, advance, navigation } = await open(t);
  page.onInput(tap({}, '原搜索'));
  const first = page.onScan();
  await page.onScan();
  assert.equal(camera.length, 1);
  page.onHide();
  await page.onShow();
  await advance(500);
  assert.deepEqual(queries, []);
  await advance();
  const second = page.onScan();
  camera[0].success({ result: ticket });
  await first;
  camera[1].success({ result: sticker });
  await second;
  await advance();
  assert.deepEqual(navigation, []);
  assert.deepEqual(queries.map(q => q.keyword), ['原搜索', id(1234)]);
});

test('从相机返回后手动打开另一单，迟到的小票不能在返回列表时二次跳转', async t => {
  const { page, camera, navigation, advance } = await open(t);
  const capture = page.onScan();
  page.onHide();
  await page.onShow();
  page.onSale(tap({ id: id(2) }));
  page.onHide();
  camera[0].success({ result: ticket });
  await capture;
  await page.onShow();
  await advance();
  assert.deepEqual(navigation, [routes.SALES_DETAIL + '?id=' + id(2)]);
});

test('隐藏和断网同时发生，恢复后先核验身份，再按最新输入读取一次', async t => {
  const { page, queries, camera, advance, load, requests, wx } = await open(t);
  let notify;
  wx.onNetworkStatusChange = fn => { notify = fn; };
  wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  await load('utils/network').start();
  requests.length = 0;
  notify({ isConnected: false });
  const capture = page.onScan();
  camera[0].success({ result: sticker });
  await capture;
  page.onInput(tap({}, '新条件'));
  page.onHide();
  await page.onShow();
  await advance();
  assert.deepEqual(queries, []);
  notify({ isConnected: true });
  await advance();
  assert.deepEqual(requests.map(r => r.url), ['/api/v1/auth/me', '/api/v1/sales/register']);
  assert.deepEqual(queries.map(q => q.keyword), ['新条件']);
});

test('扫码期间切员工不再使用原查询或跳转小票', async t => {
  const { page, queries, camera, navigation, load, advance } = await open(t);
  page.onInput(tap({}, '旧账号输入'));
  const capture = page.onScan();
  page.onHide();
  camera[0].success({ result: ticket });
  await capture;
  load('utils/auth').saveSession({ user: { ...operator, id: id(411) }, token: 'other' });
  await page.onShow();
  await advance();
  assert.equal(page.data.accessBlocked, true);
  assert.deepEqual(queries, []);
  assert.ok(!navigation.some(url => url.startsWith(routes.SALES_DETAIL)));
});

test('销售员无库存权限时无法触发已售列表检索或扫码', async t => {
  const d = await open(t, routes.SALES_UNITS, { ...operator, permissions: [PERM.SALES_CREATE] });
  await d.page.onScan();
  await d.page.onSearch();
  assert.equal(d.page.data.canViewUnits, false);
  assert.equal(d.camera.length, 0);
  assert.ok(!d.requests.some(r => r.url.endsWith('/sales/register')));
});

test('连续输入和双确认只查一次，筛选草稿与已选条件隔离，旧查询不能覆盖退款金额和原单日期', async t => {
  const { page, queries, changes, bytes, state, wx, idle, advance, navigation } = await open(t);
  for (let i = 1; i <= 10; i++) page.onInput(tap({}, '型'.repeat(i)));
  assert.equal(changes.length, 10);
  assert.ok(bytes() < 512);
  await Promise.all([page.onSearch(), page.onSearch()]);
  await advance();
  assert.deepEqual(queries.map(q => q.keyword), ['型'.repeat(10)]);

  await page.onOpenFilter();
  page.onSeller(tap({}, 2));
  page.onChoice(tap({ key: 'method', value: '现金' }));
  page.onChoice(tap({ key: 'receipt', value: 'has' }));
  assert.equal(page.data.filter.sellerId, '');
  assert.equal(page.data.filter.method, '');
  await page.onApply();
  assert.equal(queries.at(-1).sellerId, id(13));
  assert.equal(queries.at(-1).receipt, 'has');
  assert.equal(queries.at(-1).method, '现金');
  assert.equal(page.data.tags.length, 3);

  const request = wx.request;
  let release;
  wx.request = opt => request({ ...opt, success: response => { release = () => opt.success(response); } });
  const old = page.onStatus(tap({ key: 'paid' }));
  await idle();
  wx.request = request;
  state.list = [{ ...order(5), orderId: id(3), status: 'adjustment', soldAt: '2026-12-01T08:00:00Z',
    createdAt: '2026-12-02T16:01:00Z', refund: 19.95, net: -19.95 }];
  state.summary = { qty: 0, returned: 0, gross: 0, net: -19.95, refund: 19.95 };
  state.counts = { all: 1, adjustment: 1 };
  await page.onMode(tap({ mode: 'events' }));
  release();
  await old;
  const row = page.data.list[0];
  assert.equal(page.data.mode, 'events');
  assert.equal(page.data.status, 'all');
  assert.deepEqual(page.data.summary, state.summary);
  assert.deepEqual(page.data.counts, state.counts);
  assert.deepEqual([row.label, row.day, row.hour, row.originalDay], ['差价退款', '2026-12-03', '00:01', '2026-12-01']);
  page.onSale(tap({ id: row.orderId, refund: row.id }));
  assert.equal(navigation.at(-1), routes.SALES_DETAIL + '?id=' + id(3) + '&refundId=' + id(5));
});

test('翻页错误保留首屏，重试只追加缺页，输入后打开筛选不抢跑旧条件', async t => {
  const { page, state, queries, changes, advance } = await open(t, routes.SALES_UNITS);
  state.fail = 2;
  await page.onReachBottom();
  assert.ok(page.data.error);
  assert.equal(page.data.list.length, 20);
  state.fail = 0;
  await page.onRetry();
  assert.equal(page.data.list.length, 40);
  assert.deepEqual(queries.map(q => q.page), ['2', '2']);
  assert.ok(!changes.some(patch => 'list' in patch));
  page.onInput(tap({}, '已售设备'));
  await page.onOpenFilter();
  await advance();
  assert.equal(queries.length, 2);
  await page.onCloseFilter();
  assert.equal(queries.length, 3);
  assert.equal(queries.at(-1).keyword, '已售设备');
  assert.equal(queries.at(-1).pageSize, '20');
});

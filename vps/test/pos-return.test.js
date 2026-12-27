const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { openPage, tap } = require('./page-driver');
const { ROLE_PERMISSIONS } = require('../../miniprogram/constants/roles');
const routes = require('../../miniprogram/constants/routes');

// 运行真实页面、路由、请求和身份复核。只在内存里提供本次测试需要的只读响应。
const reply = (data, statusCode = 200) => ({
  statusCode, json: () => statusCode === 200 ? { code: 0, data } : { code: statusCode, message: '暂不可用' }
});
async function openCounter(t, route, read) {
  const previous = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://pos-return.invalid';
  t.after(() => {
    if (previous === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = previous;
  });
  const staff = { id: randomUUID(), storeId: randomUUID(), role: 'sales', permissions: ROLE_PERMISSIONS.sales };
  const session = { current: staff };
  const app = {
    async inject({ method, url, payload }) {
      if (method === 'GET' && url === '/api/v1/auth/me') return reply(await session.current);
      if (method === 'GET' && url === '/api/v1/sales/register') return reply({ list: [], total: 0 });
      return read(method, url, payload);
    }
  };
  const d = await openPage(t, { app, token: randomUUID(), route: route.slice(1) });
  let notify;
  d.wx.onNetworkStatusChange = listener => { notify = listener; };
  d.wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  await d.load('utils/network').start();
  return {
    d, session, staff,
    async reconnect() {
      notify({ isConnected: false });
      await d.idle();
      notify({ isConnected: true });
      await d.idle();
    }
  };
}

test('手动出库首次取选机失败，重连不重放，手动重取按原勾选顺序核价且不提交', async t => {
  const units = Array.from({ length: 4 }, () => ({
    id: randomUUID(), name: '平板', status: 'in_stock', retail: 150, priceVersion: 1
  }));
  const candidates = [], quotes = [];
  const { d, reconnect } = await openCounter(t, routes.INVENTORY, (method, url, payload) => {
    if (method === 'GET' && url === '/api/v1/units') return reply({ list: units, total: units.length });
    if (method === 'POST' && url === '/api/v1/sales/candidates') {
      candidates.push(payload.unitIds);
      if (candidates.length === 1) return reply(null, 503);
      return reply({ list: payload.unitIds.map(id => units.find(u => u.id === id)) });
    }
    if (method === 'POST' && url === '/api/v1/sales/checkout') {
      quotes.push(payload.items.map(item => item.unitId));
      const items = payload.items.map(item => ({ ...item, price: 150, basePrice: 150, changed: false }));
      return reply({ items, reviewVersion: 'test', total: 600, changeCount: 0 });
    }
    assert.fail('重取选机不应提交业务写入 ' + method + ' ' + url);
  });
  await d.page.onStartPick();
  const order = [2, 0, 3, 1];
  const ids = order.map(index => units[index].id);
  for (const index of order) d.page.onItemTap(tap({ index, id: units[index].id }));
  d.page.onConfirmPick();
  assert.deepEqual(d.navigation, [routes.POS + '?batch=1']);
  const { page } = await d.follow(routes.POS.slice(1));
  assert.equal(page.data.retryCount, 4);
  assert.equal(page.data.cart.length, 0);
  const stored = JSON.stringify([...d.storage.values()]);
  assert.ok(ids.every(id => !stored.includes(id)));
  await reconnect();
  assert.deepEqual(candidates, [ids]);
  assert.equal(quotes.length, 0);
  await Promise.all([page.onRetrySelection(), page.onRetrySelection()]);
  await d.idle();
  assert.deepEqual(candidates, [ids, ids]);
  assert.deepEqual(quotes, [ids]);
  assert.deepEqual(page.data.cart.map(item => item.id), ids);
  assert.equal(page.data.retryCount, 0);
  assert.equal(page.data.total, 600);
  assert.equal(page.data.pending, null);
  assert.equal(d.modals.length, 0);
});

async function startScan(t) {
  const id = randomUUID();
  const no = 'SO' + id.replace(/-/g, '');
  const counter = await openCounter(t, routes.POS, (method, url) => {
    assert.equal(method, 'GET');
    assert.equal(url, '/api/v1/sales-orders/' + id + '/record');
    return reply({ id, no, amount: 150, refundAmount: 0, receipts: [], refunds: [],
      items: [{ id: randomUUID(), name: '平板', channel: 'retail' }] });
  });
  const { d } = counter;
  const result = d.load('packages/staff/sales/ticket-code').encodeTicket(no);
  let complete;
  d.wx.scanCode = options => { complete = () => options.success({ result }); };
  const scanning = d.page.onScan();
  return { ...counter, complete, scanning, async visitOrder() {
    const expected = routes.SALES_DETAIL + '?id=' + id;
    assert.equal(d.page.data.scanning, false);
    assert.deepEqual(d.navigation, [expected]);
    const order = await d.follow(routes.SALES_DETAIL.slice(1));
    assert.equal(order.page.data.detail?.id, id);
    order.page.$back();
    await order.follow(routes.POS.slice(1));
    assert.deepEqual(d.navigation, [expected, 'back']);
  } };
}

test('收银台扫顾客联直接打开原单，返回后不会再次跳转', async t => {
  const { d, complete, scanning, visitOrder } = await startScan(t);
  complete();
  await scanning;
  await d.idle();
  await visitOrder();
});

for (const { title, hidden, switched } of [
  { title: '相机先于收银页回到前台时返回小票码，核验同一员工后只打开一次原单', hidden: true },
  { title: '收银页核验身份时收到小票码，核验同一员工后只打开一次原单' },
  { title: '收银页核验身份时收到小票码，若员工已切换则不得打开旧单', switched: true }
]) {
  test(title, async t => {
    const { d, session, staff, reconnect, complete, scanning, visitOrder } = await startScan(t);
    const { page } = d;
    page.onHide();
    await reconnect();
    const verification = Promise.withResolvers();
    session.current = verification.promise;
    if (hidden) {
      complete();
      await nextTurn();
    }
    const showing = page.onShow();
    try {
      if (!hidden) complete();
      await nextTurn();
      assert.equal(page.data.sessionState, 'checking');
      assert.equal(d.navigation.length, 0);
    } finally {
      verification.resolve(switched ? { ...staff, id: randomUUID() } : staff);
    }
    await Promise.all([showing, scanning]);
    await d.idle();
    if (switched) {
      assert.ok(page.data.accessBlocked);
      assert.ok(!d.navigation.some(url => url.startsWith(routes.SALES_DETAIL)));
    } else {
      assert.equal(page.data.sessionState, '');
      await visitOrder();
    }
  });
}

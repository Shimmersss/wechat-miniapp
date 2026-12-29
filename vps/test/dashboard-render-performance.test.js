const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');
const { ROLE_PERMISSIONS } = require('../../miniprogram/constants/roles');
const { DASHBOARD } = require('../../miniprogram/constants/routes');

// 同一微信宿主运行页面、组件、事件和请求缓存。测量同步读取次数和发往视图的 JSON 字节数。
async function open(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = process.env.PUBLIC_ORIGIN;
  process.env.PUBLIC_ORIGIN = 'https://dashboard.invalid';
  t.after(() => {
    if (before === undefined) delete process.env.PUBLIC_ORIGIN;
    else process.env.PUBLIC_ORIGIN = before;
  });
  const user = { id: 'manager', role: 'manager', permissions: ROLE_PERMISSIONS.manager };
  const state = {
    counts: { loanOverdue: 2, repairOverdue: 4, purchaseException: 3, stocktake: 1, customerRequests: 3,
      agentOrders: 1, agentOverlap: 1, acceptance: 12, recheck: 10, loanRecheck: 1, loanOverlap: 1,
      lowStock: 3, repairActive: 5, agentApplications: 5, agentEarnings: 1, ageing: 100 },
    amount: 10000
  };
  const reply = data => ({ statusCode: 200, json: () => ({ code: 0, data }) });
  const app = {
    async inject({ method, url, query }) {
      assert.equal(method, 'GET');
      if (url === '/api/v1/auth/me') return reply(user);
      assert.equal(url, '/api/v1/staff/dashboard');
      if (state.error) return { statusCode: 503, json: () => ({ code: 503, message: '工作台暂缺' }) };
      const asOf = new Date().toISOString();
      const data = { day: new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10), asOf, counts: { ...state.counts } };
      if (new URLSearchParams(query).get('view') === 'work')
        Object.assign(data, { inventory: { inStock: 500 }, sales: { amount: state.amount } });
      return reply(data);
    }
  };
  const d = await openPage(t, { app, token: 'fixture', route: DASHBOARD.slice(1) });
  d.requests.length = 0;
  return { ...d, user, state, events: d.load('utils/events') };
}

function observe(d) {
  const read = d.wx.getStorageSync, send = d.page.setData;
  const result = { bytes: 0, reads: 0, keys: [], notices: [] };
  d.wx.getStorageSync = key => { result.reads++; return read(key); };
  d.page.setData = function (patch, done) {
    result.bytes += Buffer.byteLength(JSON.stringify(patch));
    result.keys.push(...Object.keys(patch));
    return send.call(this, patch, done);
  };
  d.events.on('dashboard:todos', value => result.notices.push(value));
  return result;
}

function holdReply(d) {
  let release;
  const send = d.wx.request;
  d.wx.request = options => {
    d.wx.request = send;
    return send({ ...options, success: result => { release = () => options.success(result); } });
  };
  return () => release();
}

test('工作台返回时保留会话检查和一次本机核对，命中快照不重发列表，底栏不读取第二份待办', async t => {
  const d = await open(t), p = d.page;
  const tab = d.mount('#tabs', 'components/staff-tabbar/index', { active: 'dashboard', dashboardCount: p.data.taskCount });
  const local = t.mock.method(d.load('utils/dashboard-todos'), 'withDrafts');
  const result = observe(d);
  p.onHide();
  await p.onShow();
  t.mock.timers.tick(500);
  await d.idle();
  t.diagnostic(`命中快照，${result.reads} 次本机读取，${result.bytes} B 视图更新`);
  assert.equal(p.data.todos.length, 14);
  assert.equal(local.mock.callCount(), 1);
  assert.ok(result.reads <= 25);
  assert.equal(result.bytes, 0);
  assert.equal(result.notices.length, 0);
  assert.equal(d.requests.length, 0);
  const reads = result.reads;
  d.events.emit('dashboard:todos', { userId: d.user.id, todos: p.data.todos });
  await tab.refreshTodos();
  assert.equal(result.reads, reads);
  assert.equal(tab.data.todoCount, 0);
  assert.equal(tab.data.dashboardCount, p.data.taskCount);
});

test('隐藏时保存草稿，返回时保留展开状态，入库回执和待核对记录变化立即修正角标', async t => {
  const d = await open(t), p = d.page;
  const inbound = d.load('utils/inbound-pending'), sales = d.load('utils/sales-pending');
  const key = d.load('utils/inbound-draft-key').keyFor(d.user, false);
  const total = p.data.taskCount;
  p.onExpand();
  p.onHide();
  d.storage.set(key, { savedAt: 1234 });
  await p.onShow();
  assert.equal(p.data.shownTodos.length, p.data.todos.length);
  assert.equal(p.data.shownTodos[0].key, 'inboundDraft');
  assert.equal(p.data.taskCount, total + 1);
  const pending = inbound.begin(d.user, false, 1234);
  assert.equal(p.data.urgent[0].key, 'pendingInbound');
  assert.equal(p.data.taskCount, total + 1);
  assert.equal(p.data.badges.inbound, '1');
  assert.ok(!p.data.todos.some(row => row.key === 'inboundDraft'));
  d.storage.delete(key);
  inbound.finish(d.user, pending);
  const result = observe(d);
  sales.begin(d.user, 'sale');
  assert.equal(p.data.badges.scan, '1');
  assert.equal(p.data.taskCount, total + 1);
  d.storage.delete(sales.keyFor(d.user, 'sale'));
  p.onVerify(tap({ key: 'pendingSale' }));
  assert.equal(d.navigation.length, 0);
  assert.equal(p.data.taskCount, total);
  assert.equal(p.data.urgent.length, 0);
  const stock = d.load('utils/unit-pending').keyFor(d.user);
  d.storage.set(stock, { operation: 'price', id: '00000000-0000-4000-8000-000000000001',
    requestKey: 'stock_fixture', at: Date.now() });
  d.events.emit('work:pending', 'another');
  assert.equal(p.data.taskCount, total);
  d.events.emit('work:pending', d.user.id);
  assert.equal(p.data.urgent[0].key, 'pendingInventory');
  assert.equal(p.data.taskCount, total + 1);
  d.storage.delete(stock);
  d.events.emit('work:pending', d.user.id);
  assert.equal(p.data.taskCount, total);
  assert.ok(!result.keys.includes('todos') && !result.keys.includes('stats'));
  assert.equal(result.notices.length, 0);
  assert.equal(d.requests.length, 0);
});

test('业务变更和换日重读，等待期间的本机变化与远端结果合并，失败保留核对入口', async t => {
  const d = await open(t), p = d.page, sales = d.load('utils/sales-pending');
  const before = p.data.taskCount;
  const result = observe(d);
  p.onHide();
  d.events.emit('business:changed');
  d.state.counts.lowStock += 7;
  const release = holdReply(d);
  const showing = p.onShow();
  await d.idle();
  t.mock.timers.tick(250);
  assert.equal(p.data.loading, true);
  sales.begin(d.user, 'sale');
  assert.equal(p.data.taskCount, before + 1);
  release();
  await showing;
  assert.equal(p.data.loading, false);
  assert.equal(p.data.taskCount, before + 8);
  assert.equal(result.notices.length, 1);
  assert.ok(!result.notices[0].todos.some(row => row.urgent));
  assert.equal(result.keys.filter(key => key === 'todos').length, 1);
  assert.equal(d.requests.length, 1);
  d.state.amount = -150;
  await p.onRefresh();
  assert.equal(p.data.stats.sales.amount, -150);
  assert.equal(result.keys.filter(key => key === 'todos').length, 1);
  p.onHide();
  p.day = '2000-01-01';
  d.state.error = true;
  const changed = p.onShow();
  assert.equal(p.data.stats, null);
  await changed;
  assert.equal(d.requests.length, 3);
  assert.equal(p.data.taskCount, 1);
  assert.equal(p.data.urgent[0].key, 'pendingSale');
  assert.ok(p.data.error);
  d.state.error = false;
  await p.onRefresh();
  assert.equal(p.data.error, '');
  assert.equal(p.data.taskCount, before + 8);
});

test('其他员工入口底栏仅核对一次本机记录，识别迟到回执，隐藏和换人后拒收旧响应', async t => {
  const d = await open(t), p = d.page, sales = d.load('utils/sales-pending');
  const tab = d.mount('#tabs', 'components/staff-tabbar/index', { active: 'inventory' });
  const local = t.mock.method(d.load('utils/dashboard-todos'), 'withDrafts');
  await tab.refreshTodos();
  assert.equal(local.mock.callCount(), 1);
  assert.equal(tab.data.todoCount, p.data.taskCount);
  assert.equal(d.requests.length, 0);
  const before = p.data.taskCount;
  d.events.emit('business:changed');
  d.state.counts.acceptance += 5;
  const release = holdReply(d), loading = tab.refreshTodos();
  await d.idle();
  const row = sales.begin(d.user, 'sale');
  assert.equal(tab.data.todoCount, before + 1);
  release();
  await loading;
  assert.equal(tab.data.todoCount, before + 6);
  sales.finish(d.user, row);
  assert.equal(tab.data.todoCount, before + 5);
  d.events.emit('dashboard:todos', { userId: 'another', todos: [] });
  assert.equal(tab.data.todoCount, before + 5);
  tab.pauseTodos();
  d.events.emit('dashboard:todos', { userId: d.user.id, todos: [] });
  assert.equal(tab.data.todoCount, before + 5);
  await tab.refreshTodos();
  assert.equal(d.requests.length, 1);
  const finish = holdReply(d), refreshing = p.onRefresh();
  await d.idle();
  const result = observe(d);
  d.load('utils/auth').saveSession({ user: { id: 'other', role: 'sales' } });
  finish();
  await refreshing;
  assert.equal(p.data.accessBlocked, true);
  assert.equal(p.data.user, null);
  assert.equal(result.notices.length, 0);
  assert.equal(tab.data.todoCount, 0);
});

test('断网时保留当前本机待办，底栏丢弃过期数量，重新显示先核实会话再刷新工作台', async t => {
  const d = await open(t), p = d.page, sales = d.load('utils/sales-pending');
  let notify;
  d.wx.onNetworkStatusChange = listener => { notify = listener; };
  d.wx.getNetworkType = options => options.success({ networkType: 'wifi' });
  await d.load('utils/network').start();
  const tab = d.mount('#tabs', 'components/staff-tabbar/index', { active: 'pos' });
  await tab.refreshTodos();
  const before = p.data.taskCount;
  d.events.emit('business:changed');
  d.state.counts.lowStock += 10;
  const release = holdReply(d), loading = tab.refreshTodos();
  await d.idle();
  notify({ isConnected: false });
  release();
  await loading;
  assert.equal(tab.data.todoCount, before);
  sales.begin(d.user, 'sale');
  assert.equal(tab.data.todoCount, before + 1);
  assert.equal(p.data.taskCount, before + 1);
  d.requests.length = 0;
  p.onHide();
  tab.pauseTodos();
  await p.onShow();
  assert.equal(p.data.sessionState, 'offline');
  t.mock.timers.tick(61000);
  assert.equal(d.requests.length, 0);
  notify({ isConnected: true });
  await d.idle();
  assert.deepEqual(d.requests.map(r => r.url), ['/api/v1/auth/me', '/api/v1/staff/dashboard']);
  assert.equal(p.data.sessionState, '');
  assert.equal(p.data.taskCount, before + 11);
  assert.equal(p.data.urgent[0].key, 'pendingSale');
});

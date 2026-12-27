const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setImmediate: tick } = require('node:timers/promises');

require.cache[require.resolve('../../miniprogram/config/index')] = { loaded: true, exports: {
  backend: 'vps', gatewayBaseUrl: 'https://store.example', storageKeys: { user: 'u', token: 't', channel: 'ch' }
} };
require.cache[require.resolve('../../miniprogram/utils/track')] = { loaded: true, exports: { pageView() {} } };
const auth = require('../../miniprogram/utils/auth');
const network = require('../../miniprogram/utils/network');
const { openAgentCenter } = require('../../miniprogram/utils/agent-entry');
const { ROUTES } = require('../../miniprogram/utils/router');

// 用真实“我的”页面、请求层和会话管理，控制微信宿主的联网状态及各次响应的到达顺序。
function device(t, signedIn = true) {
  const storage = new Map(), calls = [], links = [], toasts = [];
  const app = { globalData: { privacy: false } };
  const agent = { id: randomUUID(), role: 'agent', agentStatus: 'active' };
  const disabled = { ...agent, role: 'customer', agentStatus: 'disabled' };
  let online = true, page;
  global.getApp = () => app;
  global.wx = {
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key), request: req => calls.push(req),
    login: req => req.success({ code: randomUUID() }), showToast: req => toasts.push(req.title),
    getNetworkType: req => req.success({ networkType: online ? 'wifi' : 'none' })
  };
  global.Page = spec => {
    page = { ...spec, $go: path => links.push(path), setData(patch) { Object.assign(this.data, patch); } };
  };
  if (signedIn) auth.saveSession({ token: randomUUID(), user: agent });
  const file = require.resolve('../../miniprogram/pages/mine/index');
  delete require.cache[file];
  require(file);
  page.onLoad({});
  page.onShow();
  t.after(() => {
    page.onUnload();
    for (const key of ['wx', 'Page', 'getApp']) delete global[key];
  });
  async function reconnect() {
    online = false;
    await network.check();
    online = true;
    await network.check();
  }
  async function reply(index, path, data, code = 0) {
    await tick();
    assert.ok(calls[index]?.url.endsWith('/auth/' + path), '预期收到第 ' + (index + 1) + ' 次请求 ' + path);
    calls[index].success({ statusCode: code || 200, data: { code, data } });
    await tick();
  }
  return { page, calls, links, toasts, agent, disabled, reconnect, reply };
}

test('重新进入“我的”确认代理已停用后，断网前的旧回包不能恢复身份、跳转或污染缓存', async t => {
  const { page, agent, disabled, reconnect, reply, calls, links } = device(t);
  const entering = page.goAgent();
  await tick();
  page.onHide();
  await reconnect();
  page.onShow();
  await reply(1, 'me', disabled);
  assert.equal(auth.getCachedUser().agentStatus, 'disabled');
  await reply(0, 'me', agent);
  await entering;
  assert.equal((await auth.verifySession()).agentStatus, 'disabled');
  assert.equal(page.data.agent, false);
  assert.equal(page.data.checkingAgent, false);
  assert.equal(calls.length, 2);
  assert.deepEqual(links, []);
});

test('同一页面断网重连也会作废旧核验', async t => {
  const { page, agent, reconnect, reply, links } = device(t);
  const beforeNetwork = page.goAgent();
  await tick();
  await reconnect();
  await reply(0, 'me', { ...agent, nickname: '旧响应' });
  await beforeNetwork;
  assert.equal(auth.getCachedUser().nickname, undefined);
  assert.deepEqual(links, []);
});

test('只离开再返回也会结束旧核验，重新点击仍可进入代理中心', async t => {
  const { page, agent, reply, links, calls } = device(t);
  const beforeHide = page.goAgent();
  await tick();
  page.onHide();
  page.onShow();
  await reply(0, 'me', { ...agent, nickname: '切页前' });
  await beforeHide;
  assert.equal(calls.length, 1);
  assert.equal(auth.getCachedUser().nickname, undefined);
  assert.deepEqual(links, []);
  const current = page.goAgent();
  await reply(1, 'me', agent);
  await current;
  assert.deepEqual(links, [ROUTES.AGENT_CENTER]);
});

test('首次微信登录后复核代理资格并进入指定页面，当前会话过期只重新登录一次', async t => {
  const { page, agent, calls, reply, links } = device(t, false);
  const first = openAgentCenter(page, assert.fail, ROUTES.AGENT_ORDERS);
  await reply(0, 'wx-login', { token: randomUUID(), user: agent });
  await reply(1, 'me', agent);
  await first;
  assert.deepEqual(links, [ROUTES.AGENT_ORDERS]);
  const expired = page.goAgent();
  await reply(2, 'me', null, 401);
  await reply(3, 'wx-login', { token: randomUUID(), user: agent });
  await expired;
  assert.equal(calls.length, 4);
  assert.deepEqual(links, [ROUTES.AGENT_ORDERS, ROUTES.AGENT_CENTER]);
});

test('入口首次登录迟到不覆盖返回后主动建立的新会话，点击后按当前停用状态刷新', async t => {
  const { page, agent, disabled, reply, toasts, links } = device(t, false);
  const old = openAgentCenter(page, assert.fail);
  await tick();
  page.onHide();
  page.onShow();
  const login = auth.silentLogin();
  assert.equal(auth.silentLogin(), login);
  await reply(1, 'wx-login', { token: randomUUID(), user: { ...agent, nickname: '当前登录' } });
  await login;
  await reply(0, 'wx-login', { token: randomUUID(), user: agent });
  await old;
  assert.equal(auth.getCachedUser().nickname, '当前登录');
  assert.deepEqual(toasts, []);
  let reads = 0;
  const current = openAgentCenter(page, () => { reads++; });
  await reply(2, 'me', disabled);
  await current;
  assert.equal(reads, 1);
  assert.match(toasts[0], /停用/);
  assert.deepEqual(links, []);
});

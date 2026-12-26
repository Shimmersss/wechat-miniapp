const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { randomUUID } = require("node:crypto");

require.cache[require.resolve("../../miniprogram/config/index")] = { loaded: true, exports: {
  backend: "vps", gatewayBaseUrl: "https://store.example", storageKeys: { user: "u", token: "t", channel: "ch" }
} };
const auth = require("../../miniprogram/utils/auth");
const { createPage } = require("../../miniprogram/utils/page");
const { http } = require("../../miniprogram/utils/request");
const { ROUTES } = require("../../miniprogram/utils/router");
const { PERM } = require("../../miniprogram/constants/roles");
const { accessKey } = require("../../miniprogram/utils/permission");

function device(t) {
  const data = new Map(), stack = [], calls = [], exits = [], app = { globalData: { privacy: false } };
  global.getApp = () => app;
  global.getCurrentPages = () => stack;
  global.wx = {
    getStorageSync: k => data.get(k),
    setStorageSync: (k, v) => data.set(k, v),
    removeStorageSync: k => data.delete(k),
    request: req => calls.push(req),
    reLaunch: ({ url }) => exits.push(url),
    redirectTo: ({ url }) => exits.push(url),
    showModal() {}, showToast() {}
  };
  global.Page = opt => {
    const page = { ...opt, route: ROUTES.DASHBOARD.slice(1), setData(patch) { Object.assign(this.data, patch); } };
    stack.push(page);
    return page;
  };
  const user = { id: randomUUID(), nickname: "员工", staffNo: randomUUID(), role: "sales",
    permissions: [PERM.DASHBOARD_VIEW, PERM.SALES_CREATE], visibleFields: ["fullImei"] };
  const token = randomUUID();
  const reply = (index, code, value, message) => calls[index].success({
    statusCode: code || 200, data: { code, message: message || "", data: value }
  });
  t.after(() => {
    for (const page of stack) page.onUnload();
    for (const key of ["wx", "Page", "getApp", "getCurrentPages"]) delete global[key];
  });
  auth.saveSession({ token, user });
  function open(opts = {}) {
    const page = createPage({ requireStaff: true, trackView: false, ...opts });
    assert.equal(page.data.accessBlocked, true);
    page.onLoad({});
    page.onShow();
    page.onReady();
    return page;
  }
  return { user, token, stack, data, calls, exits, reply, open };
}

test("同账号刷新不打断操作，字段权限变化撤下所有旧页，仅栈顶跳转", async t => {
  const { user, calls, exits, reply, open } = device(t);
  const hidden = open();
  hidden.onHide();
  const page = open();
  const renamed = { ...user, nickname: "新称呼", permissions: user.permissions.slice().reverse() };
  assert.equal(accessKey(user), accessKey(renamed));
  const first = auth.verifySession(true);
  assert.equal(first, auth.verifySession(true));
  assert.equal(calls.length, 1);
  reply(0, 0, renamed);
  await first;
  assert.equal(page.data.user.nickname, renamed.nickname);
  assert.equal(page.data.accessBlocked, false);
  const refresh = auth.verifySession(true);
  reply(1, 0, { ...renamed, visibleFields: [] });
  await refresh;
  for (const p of [hidden, page]) {
    assert.equal(p.data.accessBlocked, true);
    assert.equal(p.data.user, null);
    assert.equal(p.data.privacy, true);
  }
  await delay(8);
  assert.deepEqual(exits, [ROUTES.DASHBOARD]);
});

test("旧会话的 401 不影响新令牌，当前会话过期不重放写入", async t => {
  const { user, calls, exits, reply, open } = device(t);
  const page = open();
  const old = http.get("/auth/me");
  auth.saveSession({ token: randomUUID(), user });
  reply(0, 401);
  await assert.rejects(old, { code: 401 });
  assert.equal(auth.getCachedUser().id, user.id);
  assert.equal(page.data.accessBlocked, false);
  const write = http.post("/sales-orders", {}, { optionalSession: true });
  reply(1, 401);
  await assert.rejects(write, { code: 401 });
  await delay(8);
  assert.equal(calls.length, 2);
  assert.equal(auth.getCachedUser(), null);
  assert.equal(page.data.accessBlocked, true);
  assert.deepEqual(exits, [ROUTES.LOGIN]);
});

test("403 复核权限，隐藏页面只在恢复前台时离开，未授权无法触发翻页", async t => {
  const { user, calls, exits, reply, open } = device(t);
  let reached = 0;
  const page = open({ onReachBottom() { reached++; } });
  page.onHide();
  const denied = http.get("/staff/dashboard");
  reply(0, 403);
  await assert.rejects(denied, { code: 403 });
  assert.ok(calls[1].url.endsWith("/auth/me"));
  reply(1, 0, { ...user, permissions: [] });
  await delay(8);
  assert.equal(page.data.accessBlocked, true);
  page.onReachBottom();
  assert.equal(reached, 0);
  assert.deepEqual(exits, []);
  page.onShow();
  await delay(8);
  assert.deepEqual(exits, [ROUTES.STAFF_PROFILE]);
});

test("退出立即生效，迟到的注销响应不能结束新会话", async t => {
  const { token, calls, exits, reply, open } = device(t);
  const page = open();
  const done = auth.logout();
  assert.equal(calls[0].header.Authorization, "Bearer " + token);
  assert.equal(page.data.accessBlocked, true);
  assert.equal(auth.getCachedUser(), null);
  await delay(8);
  assert.deepEqual(exits, [ROUTES.MINE]);
  const next = { id: randomUUID(), role: "customer" };
  auth.saveSession({ token: randomUUID(), user: next });
  reply(0, 401);
  assert.equal(await done, false);
  assert.deepEqual(auth.getCachedUser(), next);
});

test("会话服务故障不换价，不主动登出；过期后的公开读取可匿名重试一次", async t => {
  const { user, calls, reply } = device(t);
  const feed = () => http.get("/shop/units", {}, { optionalSession: true, showError: false });
  const outage = feed();
  reply(0, 503, null, "会话服务暂不可用");
  await assert.rejects(outage, { code: 503 });
  assert.equal(calls.length, 1);
  assert.equal(auth.getCachedUser().id, user.id);
  const expired = feed();
  reply(1, 401);
  await delay(0);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].header.Authorization, undefined);
  reply(2, 0, { list: [] });
  await expired;
  assert.equal(auth.getCachedUser(), null);
});

test("代理停用后旧页面不会恢复", async t => {
  const { user, open, exits } = device(t);
  const agent = { ...user, role: "agent", agentStatus: "active", staffNo: undefined };
  auth.saveSession({ token: randomUUID(), user: agent });
  const page = open({ requireStaff: false, requireAgent: true });
  auth.saveSession({ user: { ...agent, agentStatus: "disabled" } });
  assert.equal(page.data.accessBlocked, true);
  await delay(8);
  assert.deepEqual(exits, [ROUTES.AGENT_LANDING]);
});

test("清除本机令牌后返回栈内的经营页面时阻止再展示", async t => {
  const { open, exits, data } = device(t);
  const page = open();
  page.onHide();
  data.delete("t");
  page.onShow();
  assert.equal(page.data.accessBlocked, true);
  await delay(8);
  assert.deepEqual(exits, [ROUTES.LOGIN]);
});

test("注销期间发起的第二次微信登录不会被更早的迟到回调覆盖", async t => {
  const { calls, data, reply } = device(t);
  const codes = [];
  wx.login = req => codes.push(req);
  data.clear();
  const old = auth.silentLogin();
  const loggedOut = auth.logout();
  reply(0, 0, {});
  await loggedOut;
  const current = auth.silentLogin();
  codes[0].success({ code: randomUUID() });
  await delay(0);
  reply(1, 0, { token: randomUUID(), user: { id: "first", role: "customer" } });
  await assert.rejects(old, /登录状态已变化/);
  assert.equal(auth.silentLogin(), current);
  assert.equal(auth.getCachedUser(), null);
  codes[1].success({ code: randomUUID() });
  await delay(0);
  reply(2, 0, { token: randomUUID(), user: { id: "second", role: "customer" } });
  await current;
  assert.equal(calls.length, 3);
  assert.equal(auth.getCachedUser().id, "second");
});

test("系统存储写满时外观仍可切换，恢复后保存选择", t => {
  device(t);
  const theme = require("../../miniprogram/utils/theme");
  const save = wx.setStorageSync;
  wx.setStorageSync = () => { throw Error("full"); };
  assert.equal(theme.set("dark"), "dark");
  assert.equal(theme.getPreference(), "dark");
  wx.setStorageSync = save;
  assert.equal(theme.set("retail"), "retail");
  assert.equal(wx.getStorageSync("xm_theme"), "retail");
});

test("登录回跳仅允许注册的员工路由，根据工作台权限选落点", () => {
  const { staffEntry, loginTarget } = require("../../miniprogram/utils/account");
  const url = ROUTES.INVENTORY + "?keyword=" + encodeURIComponent("新机 & 平板");
  assert.equal(loginTarget(encodeURIComponent(url)), url);
  for (const invalid of [ROUTES.SHOP, ROUTES.LOGIN, ROUTES.AGENT_CENTER, "/packages/staff/unknown", "https://store.example", "%2x", url + "#"]) {
    assert.equal(loginTarget(invalid), "");
  }
  assert.equal(staffEntry({ role: "customer" }), ROUTES.LOGIN);
  assert.equal(staffEntry({ role: "sales", permissions: [] }), ROUTES.STAFF_PROFILE);
  assert.equal(staffEntry({ role: "sales", permissions: [PERM.DASHBOARD_VIEW] }), ROUTES.DASHBOARD);
});

test("代理入口分辨申请和停用状态，零上限可显示，金额遮挡生效", () => {
  const { applicationState } = require("../../miniprogram/utils/agent-entry");
  const active = { status: "active", markupMax: 0 };
  assert.equal(applicationState().status, "none");
  assert.match(applicationState(active).note, /¥0/);
  assert.doesNotMatch(applicationState({ ...active, markupMax: 98 }, true).note, /98/);
  assert.equal(applicationState({ status: "rejected", reviewRemark: "核实地区" }).note, "核实地区");
  assert.equal(applicationState({ status: "pending" }).button, "刷新审核进度");
  for (const status of ["staff", "disabled"]) assert.doesNotMatch(applicationState({ status }).button, /申请/);
});

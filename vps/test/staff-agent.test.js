const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");

const adminAgent = {};
const config = { backend: "vps", gatewayBaseUrl: "https://gateway.invalid", storageKeys: { user: "u", token: "t" } };
require.cache[require.resolve("../../miniprogram/config/index")] = { loaded: true, exports: config };
require.cache[require.resolve("../../miniprogram/api/index")] = { loaded: true, exports: { adminAgent } };
require.cache[require.resolve("../../miniprogram/utils/track")] = { loaded: true, exports: { pageView() {} } };
const auth = require("../../miniprogram/utils/auth");
const { describe } = require("../../miniprogram/utils/confirm");
const ledger = require("../../miniprogram/packages/staff/agents/ledger");

function device(t, name = "settlement", role = "finance", query = {}) {
  const store = new Map(), messages = [], modals = [], links = [];
  const app = { globalData: { privacy: false }, setPrivacy(value) { this.globalData.privacy = value; } };
  const user = { id: randomUUID(), role };
  let page;
  global.wx = {
    getStorageSync: key => store.get(key),
    setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: key => store.delete(key),
    pageScrollTo() {}, hideKeyboard() {},
    showToast: msg => messages.push(msg.title),
    showModal: modal => modals.push(modal)
  };
  global.getApp = () => app;
  global.Page = spec => {
    page = { ...spec, $go: (url, data) => links.push({ url, data }), setData(patch, cb) {
      Object.assign(this.data, patch);
      cb?.();
    } };
  };
  auth.saveSession({ token: randomUUID(), user });
  const path = require.resolve("../../miniprogram/packages/staff/agents/" + name);
  delete require.cache[path];
  require(path);
  page.onLoad(query);
  t.after(() => {
    page.onUnload();
    for (const name of ["wx", "getApp", "Page"]) delete global[name];
    for (const key of Object.keys(adminAgent)) delete adminAgent[key];
  });
  return { page, store, user, messages, modals, links };
}

const tap = (id, extra = {}) => ({ currentTarget: { dataset: { id, ...extra } } });
const input = value => ({ detail: { value } });
const pending = (agentId = randomUUID(), amount = 1111.51) => ({
  id: randomUUID(), agentId, amount, name: "设备", orderId: randomUUID(), saleOrderId: randomUUID(),
  agentName: "代理", kind: amount > 0 ? "earning" : "reversal", status: "pending"
});
function data() {
  const credit = pending(), debit = pending(credit.agentId, -11.51);
  const list = [credit, debit];
  const revision = randomBytes(32).toString("hex");
  adminAgent.settlements = async () => ({ summary: {}, counts: { pending: 2 }, list, total: 2 });
  adminAgent.previewSettlement = async ids => {
    const net = ids.length === 2 ? 1100 : ids[0] === credit.id ? 1111.51 : -11.51;
    return {
      count: ids.length, agents: 1, revision, allowed: net >= 0, net, missing: net > 1100 ? 1 : 0,
      groups: [{ id: credit.agentId, count: ids.length, net }]
    };
  };
  return { credit, debit, list, revision };
}

test("转账确认保留金额千分位、标点和业务内容，只移除旧版的原因输入提示", () => {
  assert.equal(describe("确认 ¥12,345.67。保留已填写内容，填写签收说明"), "确认 ¥12,345.67。保留已填写内容");
  assert.equal(describe("请填写处理说明，如：在维修柜找到、已报警"), "确认后将记录到操作日志");
  assert.equal(describe("填写导出原因，文件含授权可见的经营数据"), "文件含授权可见的经营数据");
  assert.equal(describe("停用后其登录立即失效，填写原因"), "停用后其登录立即失效");
});

test("分组核对保留跨筛选选择，最多 100 笔，核对结果缺失、重复或收款人不符时禁止下一步", async () => {
  const list = Array.from({ length: 110 }, () => pending());
  const picked = ledger.toggle({}, list, true);
  assert.equal(Object.keys(picked).length, 100);
  const absent = ledger.selection(picked, list.slice(50));
  assert.equal(absent.outside, 50);
  assert.equal(absent.all, false);
  assert.equal(Object.keys(ledger.toggle(picked, list.slice(0, 50), true)).length, 50);
  const { credit, debit } = data();
  const selection = ledger.toggle({}, [credit, debit], true);
  const preview = await adminAgent.previewSettlement([credit.id, debit.id]);
  assert.equal(ledger.review(preview, selection).groups[0].rows.length, 2);
  assert.throws(() => ledger.review({ ...preview, count: 1 }, selection));
  assert.throws(() => ledger.review({ ...preview, groups: [{ id: randomUUID(), count: 2 }] }, selection));
  assert.throws(() => ledger.review({ ...preview, agents: 2, groups: preview.groups.concat(preview.groups) }, selection));
});

test("转账面板遮挡时不可提交，重复点击只确认一次，回执丢失只查原批次且没有存储顾客或代理资料", async t => {
  const { page, modals, user, store } = device(t);
  const { credit, debit, revision } = data();
  let writes = 0, checks = 0;
  adminAgent.settle = async payload => {
    writes++;
    assert.deepEqual(payload, { ids: [credit.id, debit.id], revision, reason: "标记 2 笔已转账" });
    throw Error("连接断开");
  };
  adminAgent.checkSettlement = async id => {
    assert.equal(id, revision);
    return ++checks === 1 ? { state: "unknown", settled: 0 } : { state: "committed", settled: 2 };
  };
  await page.onShow();
  page.onSelectAll();
  await page.onPreview();
  page.togglePrivacy();
  await page.onSettle();
  assert.equal(modals.length, 0);
  page.togglePrivacy();
  const submission = page.onSettle();
  await page.onSettle();
  assert.equal(modals.length, 1);
  assert.match(modals[0].content, /1,100\.00/);
  modals[0].success({ confirm: true });
  await submission;
  assert.equal(writes, 1);
  assert.ok(page.data.receipt);
  assert.equal(ledger.pending({ id: randomUUID() }), null);
  const record = Array.from(store.values()).find(row => row?.revision);
  assert.deepEqual(Object.keys(record).sort(), ["at", "revision"]);
  page.onHide();
  await page.onShow();
  page.onSelectAll();
  await page.onPreview();
  assert.equal(page.data.count, 0);
  assert.equal(page.data.sheet, null);
  await page.onCheck();
  assert.ok(ledger.pending(user));
  await page.onCheck();
  assert.equal(ledger.pending(user), null);
  assert.equal(page.data.receipt, null);
  assert.equal(writes, 1);
});

test("仅有审核权限的员工不可选中账目，负结算、撤销确认、无本地空间都不会写账", async t => {
  await t.test("复核人员只读", async t => {
    const { page } = device(t, "settlement", "manager");
    data();
    await page.onShow();
    page.onSelectAll();
    assert.equal(page.data.count, 0);
  });
  await t.test("移除明细后重新向服务端核对", async t => {
    const { page, modals } = device(t);
    const { credit } = data();
    let writes = 0;
    adminAgent.settle = async () => { writes++; };
    await page.onShow();
    page.onSelectAll();
    await page.onPreview();
    await page.onExclude(tap(credit.id));
    assert.equal(page.data.sheet.allowed, false);
    await page.onSettle();
    assert.equal(modals.length, 0);
    page.onClose();
    page.onToggle(tap(credit.id));
    await page.onPreview();
    const cancel = page.onSettle();
    modals[0].success({ confirm: false });
    await cancel;
    assert.ok(page.data.sheet);
    wx.setStorageSync = () => { throw Error("no space"); };
    const full = page.onSettle();
    modals[1].success({ confirm: true });
    await full;
    assert.match(page.data.notice, /储存|存储/);
    assert.equal(writes, 0);
  });
});

test("晚到的筛选与核对结果不会覆盖下一次搜索、关闭页面或登录新账号后的状态", async t => {
  const { page } = device(t);
  const { list } = data();
  await page.onShow();
  const slow = Promise.withResolvers();
  adminAgent.settlements = params => params.keyword === "第一次" ? slow.promise : Promise.resolve({ list, total: 2 });
  page.onSearchInput(input("第一次"));
  const old = page.onSearch();
  page.onSearchInput(input("第二次"));
  await page.onSearch();
  slow.resolve({ list: [], total: 0 });
  await old;
  assert.equal(page.data.total, 2);
  const quote = Promise.withResolvers();
  const preview = await adminAgent.previewSettlement(list.map(row => row.id));
  adminAgent.previewSettlement = () => quote.promise;
  page.onSelectAll();
  const hidden = page.onPreview();
  page.onHide();
  quote.resolve(preview);
  await hidden;
  assert.equal(page.data.sheet, null);
  await page.onShow();
  await page.onPreview();
  assert.ok(page.data.sheet);
  auth.saveSession({ user: { id: randomUUID(), role: "sales" }, token: randomUUID() });
  assert.equal(page.data.accessBlocked, true);
  await page.onSettle();
  assert.equal(ledger.pending(page.actor), null);
});

function reviewData() {
  const pending = { id: randomUUID(), name: "新申请人", status: "pending", version: 2 };
  const member = { id: randomUUID(), name: "代理", status: "active", version: 3, markupMax: 40 };
  adminAgent.settings = async () => ({ defaultMarkupMax: 0, lockMinutes: 30, version: 5 });
  adminAgent.applications = async () => ({ list: [pending], total: 1, counts: { pending: 1, active: 1 } });
  adminAgent.agents = async () => ({ list: [member], total: 1, counts: { pending: 1, active: 1 } });
  return { pending, member };
}

test("审核页采用老板设置的零元默认上限，申请版本与上限版本一并校验，过期后只重新读取", async t => {
  const { page, modals } = device(t, "review", "manager");
  const { pending } = reviewData();
  let submitted;
  adminAgent.review = async (id, data) => {
    submitted = { id, ...data };
    adminAgent.settings = async () => ({ defaultMarkupMax: 50, version: 6 });
    throw Object.assign(Error("上限已变化"), { code: 409 });
  };
  await page.onShow();
  assert.equal(page.data.isOwner, false);
  page.onOpen(tap(null, { mode: "settings" }));
  assert.equal(page.data.editor, null);
  page.onOpen(tap(pending.id, { mode: "review" }));
  assert.equal(page.data.editor.value, "0");
  page.onMode(tap(null, { mode: "custom" }));
  assert.equal(page.data.editor.custom, false);
  const result = page.onSave();
  await page.onSave();
  assert.equal(modals.length, 1);
  assert.match(modals[0].content, /¥0\.00/);
  modals[0].success({ confirm: true });
  await result;
  assert.deepEqual(submitted, { id: pending.id, version: 2, approve: true, remark: modals[0].title, settingsVersion: 5 });
  assert.equal(page.data.settings.defaultMarkupMax, 50);
  assert.equal(page.data.notice, "上限已变化");
  assert.equal(page.data.editor, null);
});

test("单独加价和退回申请二次确认，默认与个人金额分开，可见反馈不含内部资料", async t => {
  const { page, modals } = device(t, "review", "boss");
  const { pending, member } = reviewData();
  const operations = [];
  adminAgent.review = async (id, data) => operations.push({ id, ...data });
  adminAgent.updateAgent = adminAgent.review;
  await page.onShow();
  page.onOpen(tap(pending.id, { mode: "review" }));
  page.onDecision(tap(null, { decision: "no" }));
  await page.onSave();
  assert.equal(modals.length, 0);
  page.onReason(tap(null, { index: 0 }));
  const reject = page.onSave();
  modals[0].success({ confirm: true });
  await reject;
  assert.equal(operations[0].remark, modals[0].title);
  assert.match(operations[0].remark, /核对联系方式/);
  assert.ok(!operations[0].remark.includes(pending.name));
  assert.equal(operations[0].approve, false);
  await page.onFilter(tap(null, { value: "active" }));
  page.onOpen(tap(member.id, { mode: "limit" }));
  for (const value of ["100000.01", "-1", "1.234", ""]) {
    page.onDraft(input(value));
    await page.onSave();
    assert.ok(page.data.editor.error);
    assert.equal(modals.length, 1);
  }
  page.onDraft(input("0"));
  page.togglePrivacy();
  await page.onSave();
  assert.equal(modals.length, 1);
  page.togglePrivacy();
  const change = page.onSave();
  modals[1].success({ confirm: true });
  await change;
  assert.deepEqual(operations[1], { id: member.id, version: member.version, reason: modals[1].title, markupMax: "0" });
  page.onOpen(tap(member.id, { mode: "limit" }));
  page.onHide();
  assert.equal(page.data.editor, null);
});

test("员工代理订单按权限提供跟进、销售、收益入口，返回保留搜索范围并停止旧的到期刷新", async t => {
  const { ROUTES } = require("../../miniprogram/utils/router");
  for (const role of ["sales", "finance"]) await t.test(role, async t => {
    const id = randomUUID(), agentId = randomUUID(), saleOrderId = randomUUID();
    const { page, links } = device(t, "orders", role, { agentId });
    const row = { id, saleOrderId, agentId, status: "sold" };
    const locked = { id: randomUUID(), agentId, status: "locked", lockExpiresAt: "2026-11-15T10:01:00Z" };
    const queries = [];
    adminAgent.orders = async query => {
      queries.push(query);
      return { list: [row, locked], total: 2, counts: { sold: 1, locked: 1 }, serverTime: "2026-11-15T10:00:00Z" };
    };
    await page.onShow();
    assert.equal(page.data.counts.all, 2);
    assert.ok(page.expiryTimer);
    page.onSale(tap(id));
    page.onFollow(tap(id));
    page.onLedger(tap(id));
    assert.deepEqual(links, [
      { url: ROUTES.SALES_DETAIL, data: { id: saleOrderId } },
      role === "sales" ? { url: ROUTES.CUSTOMER_REQUEST_DETAIL, data: { id } }
        : { url: ROUTES.AGENT_SETTLEMENT, data: { orderId: id } }
    ]);
    page.onSearchInput(input("型号"));
    await page.onSearch();
    page.onHide();
    assert.equal(page.expiryTimer, null);
    await page.onShow();
    assert.equal(queries.at(-1).agentId, agentId);
    assert.equal(queries.at(-1).keyword, "型号");
    await page.onAgent(tap(id));
    assert.equal(page.data.keyword, "");
    assert.equal(queries.at(-1).agentId, agentId);
  });
});

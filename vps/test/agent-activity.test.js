const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const client = {};
require.cache[require.resolve("../../miniprogram/api/index")] = { loaded: true, exports: { agent: client } };
const { activity, orderRow, earningRow } = require("../../miniprogram/packages/agent/activity");
const { storeTime } = require("../../miniprogram/utils/format");
const now = "2026-12-31T16:01:02Z";

function setup(t, income, query) {
  global.wx = { pageScrollTo() {} };
  const page = { ...activity(income), __authOk: true, __visible: true, setData(data) { Object.assign(this.data, data); } };
  page.onLoad(query);
  t.after(() => { page.onUnload(); delete global.wx; });
  return page;
}

test("订单截止、待抵扣及已冲回文案按服务端状态展示，跨年按北京时间", () => {
  assert.equal(storeTime(now), "2027-01-01 00:01");
  assert.equal(storeTime(null), "");
  assert.equal(storeTime("无时间"), "");
  assert.equal(orderRow({ lockExpiresAt: now, earningStatus: "reversed" }).lockText, "01-01 00:01");
  assert.equal(orderRow({ reversalStatus: "pending" }).hint, "退货待抵扣");
  assert.equal(orderRow({ reversalStatus: "settled" }).hint, "退货已抵扣");
  assert.equal(earningRow({ kind: "reversal", status: "pending", amount: -39.81 }).statusText, "待抵扣");
  assert.equal(earningRow({ status: "reversed", amount: 29.56 }).cancelled, true);
});

test("订单切换状态时清空旧页，慢响应不覆盖新筛选，离开取消截止刷新", async t => {
  const page = setup(t, false);
  const rows = (status) => ({
    counts: { locked: 1, sold: 1 }, serverTime: now, total: 1,
    list: [{ id: randomUUID(), status, lockExpiresAt: "2026-12-31T16:22:00Z" }]
  });
  let finish;
  client.orders = ({ status }) => status ? rows(status) : new Promise(r => { finish = r; });
  const initial = page.onShow();
  const change = page.onFilter({ currentTarget: { dataset: { value: "locked" } } });
  assert.deepEqual(page.data.list, []);
  await change;
  finish(rows("sold"));
  await initial;
  assert.equal(page.data.counts.all, 2);
  assert.equal(page.data.list[0].status, "locked");
  assert.ok(page.expiryTimer);
  const timer = page.expiryTimer;
  const cancel = t.mock.method(global, "clearTimeout");
  page.onHide();
  assert.equal(cancel.mock.calls.at(-1).arguments[0], timer);
  assert.equal(page.expiryTimer, null);
});

test("关联订单须为真实编号，断网后重试保留原筛选，查全部时清理范围", async t => {
  const page = setup(t, true, { orderId: "bad", status: "constructor" });
  assert.equal(page.data.status, "");
  let calls = 0;
  client.commissions = params => {
    assert.equal(params.orderId, undefined);
    if (++calls === 1) throw Error("断网");
    return { list: [], total: 0, counts: {}, summary: { pendingAmount: -88, settledAmount: 100 } };
  };
  await page.onShow();
  assert.equal(calls, 0);
  await page.onAll();
  assert.equal(page.data.error, "断网");
  await page.onRetry();
  assert.equal(page.data.summary.pendingAmount, -88);
  assert.equal(page.data.counts.all, 0);
});

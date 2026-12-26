const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { PERM } = require("../../miniprogram/constants/roles");
const { layoutTicket } = require("../../miniprogram/packages/staff/sales/ticket-pdf");

// 该文件独立于小程序私有配置，模拟终端存储与重进页面。接口并发核对另在真实 PostgreSQL 中运行。
const config = { env: "develop", backend: "vps", gatewayBaseUrl: "https://store.example", storageKeys: { user: "user" } };
const configPath = require.resolve("../../miniprogram/config/index");
require.cache[configPath] = { exports: config };
const modulePath = require.resolve("../../miniprogram/utils/sales-pending");
function reload() {
  delete require.cache[modulePath];
  return require(modulePath);
}
const user = { role: "boss", id: randomUUID(), permissions: [PERM.SALES_CREATE, PERM.REFUND] };
function storage(t) {
  const data = new Map([["user", user]]);
  global.wx = {
    getStorageSync: key => data.get(key),
    setStorageSync: (key, value) => data.set(key, value),
    removeStorageSync: key => data.delete(key),
    showModal: options => options.success({ confirm: true })
  };
  t.after(() => { delete global.wx; });
  return data;
}

test("核对编号跨重启保存，按后端、身份和操作分开，不保存表单", async t => {
  const data = storage(t);
  const first = reload();
  const sale = first.begin(user, "sale");
  const second = reload();
  const key = second.keyFor(user, "sale");
  assert.deepEqual(Object.keys(data.get(key)).sort(), ["at", "kind", "requestKey"]);
  assert.deepEqual(second.read(user, "sale"), sale);
  assert.throws(() => second.begin(user, "sale"), /先核对/);
  assert.equal(second.read(user, "refund"), null);
  assert.equal(second.read({ ...user, permissions: [] }, "sale"), null);
  assert.equal(second.read({ ...user, id: randomUUID() }, "sale"), null);
  for (const field of ["backend", "env", "gatewayBaseUrl"]) {
    const value = config[field];
    config[field] = value + "-other";
    assert.equal(second.read(user, "sale"), null);
    config[field] = value;
  }
  data.set("user", { ...user, id: randomUUID() });
  await assert.rejects(second.check(user, sale, () => assert.fail("换号后不能核对")), /账号已变化/);
  assert.throws(() => second.begin(user, "refund", randomUUID()), /账号已变化/);
  data.set("user", user);
  assert.equal(second.rejected({ code: 503 }), false);
  assert.equal(second.rejected({ code: 409 }), true);
  await assert.rejects(second.check(user, sale, async () => ({ state: "committed" })), /未能确认/);
  assert.deepEqual(second.read(user, "sale"), sale);
  const settled = await second.check(user, sale, async body => {
    assert.deepEqual(body, { kind: "sale", requestKey: sale.requestKey, reason: "核对开单结果" });
    return { state: "closed" };
  });
  assert.equal(settled.state, "closed");
  const next = second.begin(user, "sale");
  first.finish(user, sale);
  assert.deepEqual(second.read(user, "sale"), next);
});

test("退款核对必须匹配原单，取消、断网、存储异常都不重发", async t => {
  const data = storage(t);
  const pending = reload();
  const orderId = randomUUID();
  const row = pending.begin(user, "refund", orderId);
  const modal = wx.showModal;
  wx.showModal = options => options.success({ cancel: true });
  assert.equal(await pending.check(user, row, () => assert.fail("已取消")), null);
  wx.showModal = modal;
  await assert.rejects(pending.check(user, row, async () => { throw new Error("断网"); }), /断网/);
  await assert.rejects(pending.check(user, row, async () => ({ state: "committed", orderId: randomUUID() })), /未能确认/);
  assert.deepEqual(pending.read(user, "refund"), row);
  wx.removeStorageSync = () => { throw new Error("存储不可写"); };
  const result = await pending.check(user, row, async r => {
    assert.equal(r.orderId, orderId);
    return { state: "committed", orderId };
  });
  assert.equal(result.state, "committed");
  assert.throws(() => pending.begin(user, "refund", orderId), /先核对/);
  data.set(pending.keyFor(user, "refund"), { kind: "refund" });
  assert.throws(() => pending.read(user, "refund"), /不完整/);
  wx.setStorageSync = () => {};
  assert.throws(() => pending.begin(user, "sale"), /未提交/);
});

test("两种小票纸宽都能分页打印长规格，每台价格及退款仅出现一次", () => {
  const ctx = {
    measureText(value) {
      const size = Number(this.font.match(/(\d+)px/)[1]);
      return { width: Array.from(value).reduce((px, c) => px + (c.charCodeAt(0) < 128 ? 0.6 : 1) * size, 0) };
    }
  };
  const items = Array.from({ length: 100 }, (_, i) => ({
    name: "手机 16 Ultra", spec: i ? "黑色 256G" : "超长型号".repeat(300),
    price: 94449.99, refunded: 10.25
  }));
  const ticket = {
    no: randomUUID(), soldAt: "2026-12-27 10:08", payMethod: "微信", items,
    amount: 9444999, refundAmount: 1025, netAmount: 9443974
  };
  for (const width of [58, 80]) {
    const pages = layoutTicket(ctx, ticket, width, "数码门店");
    assert.ok(pages.length > 1);
    for (const page of pages) {
      assert.equal(page.width, width);
      assert.ok(page.height <= 220 && page.height > 0);
      for (const op of page.ops) assert.ok(op.y > 0 && op.y < page.height);
    }
    const texts = pages.flatMap(p => p.ops.map(op => op.text));
    assert.equal(texts.filter(x => x === "成交价").length, 100);
    assert.equal(texts.filter(x => x === "退差价").length, 100);
    assert.equal(texts.filter(x => x === "净实收").length, 1);
  }
  assert.throws(() => layoutTicket(ctx, ticket, 75, "数码门店"), /纸宽/);
});

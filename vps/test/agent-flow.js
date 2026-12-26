const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

module.exports = async function agentFlow(t, { call, owner, session, customer, sales, boss, fixturePhone }) {
  const agent = customer.token;
  const buyer = await session();
  const orderList = (params = {}, token = agent, expected) => call("GET", "/agent/orders", params, token, expected);
  const entries = (params = {}, token = agent, expected) => call("GET", "/agent/commissions", params, token, expected);
  const units = (await call("GET", "/agent/units", { keyword: "测试银灰", pageSize: 10 }, agent)).list.slice();
  const device = async (markup = 17.52) => {
    const { id: unitId } = units.shift();
    const path = "/agent/units/" + unitId;
    const quote = await call("POST", path + "/quote", { markup }, agent);
    await call("PUT", path + "/markup", { markup }, agent, 200, {
      "If-Match": '"' + quote.revision + '"', "X-Action-Reason": encodeURIComponent("确认代理加价"),
    });
    const link = await call("POST", "/share/links", { unitId, channel: "agent" }, agent);
    const body = { unitId, phone: fixturePhone, name: "试用顾客", requestKey: randomUUID() };
    const submit = (expected = 200, data = body, token = buyer.token) =>
      call("POST", "/shop/orders", data, token, expected, { "X-Channel": link.shareId });
    return { unitId, submit, body, quote };
  };
  async function makeSale(markup) {
    const { unitId, submit, quote } = await device(markup);
    const [order, replay] = await Promise.all([submit(), submit()]);
    assert.equal(order.id, replay.id);
    assert.equal(order.agentOrder.sharePrice, quote.sharePrice);
    assert.equal(order.agentOrder.markup, undefined);
    const detail = await orderList({ orderId: order.id });
    assert.deepEqual(detail.counts, { locked: 1 });
    assert.ok(Date.parse(detail.serverTime) < Date.parse(detail.list[0].lockExpiresAt));
    assert.equal(detail.list[0].sharePrice, quote.sharePrice);
    assert.equal(detail.list[0].markup, markup);
    for (const value of [fixturePhone, "试用顾客", "agentBase", "agent_base", "internalNote", "内部档案", "serialNo"])
      assert.ok(!JSON.stringify(detail).includes(value), value);
    const data = { items: [{ unitId, channel: "agent", priceVersion: order.agentOrder.priceVersion }], customerRequestId: order.id };
    const plan = await call("POST", "/sales/quote", data, sales.token);
    assert.equal(plan.total, quote.sharePrice);
    const sale = await call("POST", "/sales-orders", {
      ...data, requestKey: randomUUID(), payMethod: "微信", paymentConfirmed: true,
    }, sales.token);
    assert.equal(sale.amount, quote.sharePrice);
    const sold = await orderList({ status: "sold", orderId: order.id });
    assert.equal(sold.list[0].earningStatus, "pending");
    const result = await entries({ orderId: order.id });
    assert.equal(result.summary, undefined);
    assert.equal(result.total, 1);
    assert.equal(result.list[0].amount, markup);
    assert.equal(result.list[0].orderId, order.id);
    return { sale, order, entry: result.list[0] };
  }
  const refund = sale => call("POST", "/sales-orders/" + sale.id + "/refund", {
    requestKey: randomUUID(), reason: "整机退货", items: [{ itemId: sale.items[0].id }],
  }, boss.token);
  const settle = (ids, token = boss.token, expected = 200) =>
    call("POST", "/admin/agent-earnings/settle", { ids, reason: "确认已线下转账" }, token, expected);

  await t.test("邀请只读直属关系，退回后可按原邀请人再申请，邀请与商品分享互相隔离", async () => {
    const invite = (token, params = {}, expected) => call("GET", "/agent/invite", params, token, expected);
    const list = await invite(agent, { page: 1 });
    assert.match(list.shareId, /^[A-Za-z0-9_-]{16}$/);
    assert.match(list.inviteCode, /^[A-Z0-9]{8}$/);
    assert.equal(list.total, 0);
    assert.equal(list.active, 0);
    assert.equal(list.members, undefined);
    assert.deepEqual((await invite(agent)).members, []);
    await invite(boss.token, {}, 403);
    await invite(buyer.token, {}, 403);
    await call("GET", "/shop/shares/" + list.shareId, {}, buyer.token, 404);
    const link = "/agent/invitations/" + list.shareId;
    await call("GET", link, {}, agent, 409);
    await call("GET", link, {}, null, 401);
    await call("GET", link, {}, boss.token, 403);
    await call("GET", "/agent/invitations/bad", {}, buyer.token, 404);
    const data = await call("GET", link, {}, buyer.token);
    assert.deepEqual(data, { inviteCode: list.inviteCode });
    const poster = await call("GET", "/agent/invite/poster", {}, agent);
    assert.equal(list.posterAvailable, false);
    assert.equal(poster.shareId, list.shareId);
    assert.equal(poster.qrcodeStatus, "unconfigured");
    assert.equal(poster.qrcode, null);
    await call("GET", "/agent/invite/poster", {}, buyer.token, 403);

    const friend = await session();
    const other = await session();
    const payload = { name: "代理申请人", region: "广东省 广州市 海珠区", phone: fixturePhone, agreed: true };
    const apply = (token, extra, expected) => call("POST", "/agent/applications",
      { ...payload, inviteCode: data.inviteCode.toLowerCase(), ...extra }, token, expected);
    await apply(friend.token, { agreed: false }, 400);
    await apply(friend.token, { inviteCode: "xx" }, 400);
    assert.equal((await apply(friend.token)).status, "pending");
    await apply(friend.token, {}, 409);
    const review = async (applicant, approve) => {
      const res = await call("GET", "/admin/agent-applications", {}, boss.token);
      const application = res.list.find(a => a.id === applicant.user.id);
      assert.equal(application.inviterId, customer.user.id);
      await call("POST", "/admin/agent-applications/" + application.id + "/review", {
        approve, remark: approve ? "申请资料已核实" : "请核对所在地区", version: application.version, markupMax: 88,
      }, boss.token);
    };
    await review(friend, false);
    const rejected = await call("GET", "/agent/me", {}, friend.token);
    assert.equal(rejected.inviterCode, data.inviteCode);
    await apply(friend.token, { region: "广东省 广州市 荔湾区" });
    await review(friend, true);
    const active = await invite(friend.token, { page: 1 });
    assert.notEqual(active.shareId, list.shareId);
    await apply(other.token);
    await apply(buyer.token, { inviteCode: active.inviteCode });
    const first = await invite(agent, { page: 1, pageSize: 1 });
    const next = await invite(agent, { page: 2, pageSize: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.active, 1);
    assert.equal(first.list.length, 1);
    assert.equal(next.list[0].status, "active");
    assert.deepEqual(Object.keys(next.list[0]).sort(), ["appliedAt", "name", "status"]);
    assert.ok(!JSON.stringify(next).includes(payload.name));
    assert.equal((await invite(friend.token, { page: 1 })).total, 1);

    const record = (await call("GET", "/admin/agents", { status: "active" }, boss.token)).list.find(a => a.id === friend.user.id);
    await call("PATCH", "/admin/agents/" + record.id, { version: record.version, status: "disabled", reason: "核实停用邀请" }, boss.token);
    await call("GET", "/agent/invitations/" + active.shareId, {}, other.token, 404);
    await invite(friend.token, {}, 403);
    await call("GET", "/agent/invite/poster", {}, friend.token, 403);
  });

  await t.test("订单查询隔离代理，顾客取消、门店关单与到期释放，内部处理原因留在门店", async () => {
    await orderList({}, buyer.token, 403);
    await orderList({ orderId: "not-an-id" }, agent, 400);
    await entries({ agentId: customer.user.id }, agent, 400);
    await entries({}, null, 401);
    assert.equal((await orderList({ orderId: randomUUID() })).total, 0);
    const { submit, body } = await device();
    await submit(400, body, agent);
    const order = await submit();
    await submit(409, { ...body, name: "冲突内容" });
    await call("PATCH", "/shop/requests/" + order.id + "/cancel", {
      requestKey: randomUUID(), reason: "取消订单", version: order.version,
    }, buyer.token);
    assert.equal((await orderList({ orderId: order.id })).list[0].releaseReason, "顾客已取消");
    const closed = await (await device()).submit();
    const note = "内部备注".repeat(45);
    await call("PATCH", "/customer-requests/" + closed.id + "/status", {
      status: "closed", requestKey: randomUUID(), reason: note, version: closed.version,
    }, boss.token);
    const released = await orderList({ orderId: closed.id });
    assert.ok(!JSON.stringify(released).includes("内部备注"));
    assert.equal(released.list[0].releaseReason, "门店已关闭订单");
    const expired = await (await device()).submit();
    await owner.query("UPDATE agent_orders SET lock_expires_at=now()-interval '1 second' WHERE request_id=$1", [expired.id]);
    const page = await orderList({ status: "released", pageSize: 2 });
    assert.equal(page.total, 3);
    assert.equal(page.list.length, 2);
    assert.equal(page.list[0].releaseReason, "超过保留时间");
    assert.deepEqual(page.counts, { released: 3 });
    assert.equal((await entries()).total, 0);
  });

  await t.test("分享价成交，未转账退货冲回，已转账退货形成负数，按原单核实", async () => {
    const first = await makeSale(17.52);
    assert.equal((await entries()).summary.pendingAmount, 17.52);
    await refund(first.sale);
    await settle([first.entry.id], boss.token, 409);
    assert.equal((await entries()).summary.pendingAmount, 0);
    assert.equal((await orderList({ orderId: first.order.id })).list[0].earningStatus, "reversed");
    const second = await makeSale(13.26);
    await settle([second.entry.id], sales.token, 403);
    assert.equal((await settle([second.entry.id])).settled, 1);
    await settle([second.entry.id], boss.token, 409);
    await refund(second.sale);
    const { list, counts } = await entries({ orderId: second.order.id });
    assert.deepEqual(counts, { pending: 1, settled: 1 });
    assert.equal(list[0].kind, "reversal");
    assert.equal(list[0].amount, -13.26);
    assert.equal(list[1].amount, 13.26);
    assert.equal((await orderList({ orderId: second.order.id })).list[0].reversalStatus, "pending");
    const page = await entries({ status: "pending" });
    assert.deepEqual(page.summary, { pendingAmount: -13.26, settledAmount: 13.26 });
    assert.deepEqual(page.counts, { pending: 1, settled: 1, reversed: 1 });
    assert.equal(page.total, 1);
    assert.equal((await entries({ status: "pending", orderId: first.order.id })).total, 0);
  });
};

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

module.exports = async function agentFlow(t, { call, app, owner, session, customer, sales, boss, fixturePhone }) {
  const agent = customer.token;
  const buyer = await session();
  const orderList = (params = {}, token = agent, expected) => call("GET", "/agent/orders", params, token, expected);
  const entries = (params = {}, token = agent, expected) => call("GET", "/agent/commissions", params, token, expected);
  const units = (await call("GET", "/agent/units", { keyword: "测试银灰", pageSize: 10 }, agent)).list.slice();
  const device = async (markup = 17.52, provider = agent, shopper = buyer) => {
    const { id: unitId } = units.shift();
    const path = "/agent/units/" + unitId;
    const quote = await call("POST", path + "/quote", { markup }, provider);
    await call("PUT", path + "/markup", { markup }, provider, 200, {
      "If-Match": '"' + quote.revision + '"', "X-Action-Reason": encodeURIComponent("确认代理加价"),
    });
    const link = await call("POST", "/share/links", { unitId, channel: "agent" }, provider);
    const body = { unitId, phone: fixturePhone, name: "试用顾客", requestKey: randomUUID() };
    const submit = (expected = 200, data = body, token = shopper.token) =>
      call("POST", "/shop/orders", data, token, expected, { "X-Channel": link.shareId });
    return { unitId, submit, body, quote };
  };
  async function makeSale(markup, provider = agent) {
    const { unitId, submit, quote } = await device(markup, provider, await session());
    const [order, replay] = await Promise.all([submit(), submit()]);
    assert.equal(order.id, replay.id);
    assert.equal(order.agentOrder.sharePrice, quote.sharePrice);
    assert.equal(order.agentOrder.markup, undefined);
    const detail = await orderList({ orderId: order.id }, provider);
    assert.deepEqual(detail.counts, { locked: 1 });
    assert.ok(Date.parse(detail.serverTime) < Date.parse(detail.list[0].lockExpiresAt));
    assert.equal(detail.list[0].sharePrice, quote.sharePrice);
    assert.equal(detail.list[0].markup, markup);
    for (const value of [fixturePhone, "试用顾客", "agentBase", "agent_base", "internalNote", "内部档案", "serialNo"])
      assert.ok(!JSON.stringify(detail).includes(value), value);
    const data = { items: [{ unitId, channel: "agent", priceVersion: order.agentOrder.priceVersion }], customerRequestId: order.id };
    const plan = await call("POST", "/sales/quote", data, sales.token);
    assert.equal(plan.total, quote.sharePrice);
    const checkout = { ...data, payMethod: "微信" };
    const review = await call("POST", "/sales/checkout", checkout, sales.token);
    assert.equal(review.total, quote.sharePrice);
    assert.equal(review.items[0].basePrice, quote.sharePrice);
    assert.doesNotMatch(JSON.stringify(review), /markup|agentBase|internalNote/);
    await call("POST", "/sales/checkout", { ...checkout, items: [{ ...data.items[0], price: 3 }] }, sales.token, 400);
    await call("POST", "/sales/checkout", { ...checkout, items: [{ ...data.items[0], channel: "retail" }] }, sales.token, 400);
    const created = await call("POST", "/sales-orders", {
      ...checkout, requestKey: randomUUID(), paymentConfirmed: true, confirmed: true, reviewVersion: review.reviewVersion,
    }, sales.token);
    const sale = await call("GET", "/sales-orders/" + created.id, {}, sales.token);
    await call("POST", "/sales/checkout", checkout, sales.token, 409);
    assert.equal(sale.amount, quote.sharePrice);
    const sold = await orderList({ status: "sold", orderId: order.id }, provider);
    assert.equal(sold.list[0].earningStatus, "pending");
    const result = await entries({ orderId: order.id }, provider);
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

  await t.test("审核人与老板分权，默认金额需要核对版本，可显式设为零，财务目录只含收款资料", async () => {
    const manager = await session({ role: "manager" });
    const finance = await session({ role: "finance" });
    const newcomer = await session();
    const settings = "/admin/agent-settings";
    const path = "/admin/agent-applications";
    await call("POST", "/agent/applications", {
      name: "新申请人", region: "江苏省 南京市", phone: fixturePhone, agreed: true,
    }, newcomer.token);
    const word = { keyword: "南京市" };
    await call("GET", path, word, finance.token, 403);
    await call("GET", "/admin/agents", { pageSize: 101 }, boss.token, 400);
    const applicants = await call("GET", path, word, manager.token);
    assert.equal(applicants.counts.pending, 1);
    const item = applicants.list[0];
    assert.equal(item.id, newcomer.user.id);
    const review = path + "/" + item.id + "/review";
    const payload = { version: item.version, approve: true, remark: "确认通过申请" };
    const base = await call("GET", settings, {}, boss.token);
    const patch = { version: base.version, defaultMarkupMax: 0, reason: "调整默认上限" };
    await call("PUT", settings, patch, manager.token, 403);
    await call("POST", review, { ...payload, markupMax: 10 }, manager.token, 403);
    await call("POST", review, { ...payload, admin: true }, boss.token, 400);
    await call("POST", review, { ...payload, settingsVersion: base.version, markupMax: 10 }, boss.token, 400);
    const zero = await call("PUT", settings, patch, boss.token);
    assert.equal(zero.defaultMarkupMax, 0);
    await call("PUT", settings, patch, boss.token, 409);
    await call("POST", review, { ...payload, settingsVersion: base.version }, manager.token, 409);
    const active = await call("POST", review, { ...payload, settingsVersion: zero.version }, manager.token);
    assert.equal(active.markupMax, 0);
    await call("POST", review, { ...payload, settingsVersion: zero.version }, manager.token, 409);
    await call("PUT", settings, { ...patch, version: zero.version, defaultMarkupMax: base.defaultMarkupMax }, boss.token);
    const directory = (query, token = manager.token) => call("GET", "/admin/agents", query, token);
    assert.equal((await directory(word)).list[0].markupMax, 0);
    assert.equal((await directory({ keyword: "%" })).total, 0);
    assert.equal((await directory({ keyword: item.id.slice(-8) })).total, 1);
    assert.equal((await directory({ status: "pending" }, finance.token)).total, 0);
    assert.equal((await directory({ keyword: fixturePhone }, finance.token)).total, 0);
    const payees = await directory({ keyword: item.name }, finance.token);
    assert.deepEqual(payees.list, [{ id: item.id, name: item.name, status: "active", phoneTail: fixturePhone.slice(-4) }]);
    const edit = "/admin/agents/" + item.id;
    const change = { markupMax: "33.25", reason: "调整单独上限", version: active.version };
    await call("PATCH", edit, change, manager.token, 403);
    await call("PATCH", edit, { ...change, markupMax: "100000.01" }, boss.token, 400);
    const updated = await call("PATCH", edit, change, boss.token);
    assert.equal(updated.markupMax, 33.25);
    await call("PATCH", edit, change, boss.token, 409);
    const disabled = await call("PATCH", edit, { status: "disabled", reason: "停用资格", version: updated.version }, manager.token);
    assert.equal(disabled.status, "disabled");
    const restored = await call("PATCH", edit, { status: "active", reason: "恢复资格", version: disabled.version }, manager.token);
    assert.equal(restored.markupMax, 33.25);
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
    const finance = await session({ role: "finance" });
    const storeOrders = (data, token = finance.token, expected) => call("GET", "/admin/agent-orders", data, token, expected);
    await storeOrders({}, buyer.token, 403);
    await storeOrders({ status: "pending" }, boss.token, 400);
    await storeOrders({ orderId: "invalid" }, boss.token, 400);
    await storeOrders({ pageSize: 101 }, boss.token, 400);
    await storeOrders({ phone: fixturePhone }, finance.token, 400);
    const byReceipt = await storeOrders({ orderId: order.id });
    assert.deepEqual(byReceipt.counts, { locked: 1 });
    assert.ok(Date.parse(byReceipt.serverTime) < Date.parse(byReceipt.list[0].lockExpiresAt));
    assert.equal(byReceipt.list[0].markup, 17.52);
    for (const field of ["customerName", "customerPhone", "agentBase", "release_reason", "unit_snapshot", "imei1"])
      assert.ok(!(field in byReceipt.list[0]), field);
    assert.equal((await storeOrders({ keyword: fixturePhone })).total, 0);
    const byUnit = await storeOrders({ keyword: byReceipt.list[0].name, agentId: customer.user.id, status: "locked" }, sales.token);
    assert.equal(byUnit.list[0].customerPhone, fixturePhone);
    assert.equal(byUnit.list[0].markup, undefined);
    assert.equal(byUnit.list[0].agentBase, undefined);
    assert.equal((await storeOrders({ agentId: randomUUID() })).total, 0);
    assert.equal((await storeOrders({ keyword: order.id.slice(-8).toUpperCase() })).list[0].id, order.id);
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
    for (const token of [finance.token, sales.token, boss.token]) {
      const record = await storeOrders({ orderId: closed.id }, token);
      assert.equal(record.list[0].releaseReason, "门店已关闭订单");
      assert.ok(!JSON.stringify(record).includes("内部备注"));
    }
    const expired = await (await device()).submit();
    await owner.query("UPDATE agent_orders SET lock_expires_at=now()-interval '1 second' WHERE request_id=$1", [expired.id]);
    const ended = await storeOrders({ orderId: expired.id });
    assert.equal(ended.list[0].status, "released");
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
    const storeSold = (token = boss.token) => call("GET", "/admin/agent-orders", { status: "sold", orderId: first.order.id }, token);
    assert.equal((await storeSold()).list[0].saleOrderId, first.sale.id);
    assert.equal((await storeSold()).list[0].earningStatus, "pending");
    assert.equal((await storeSold(sales.token)).list[0].earningStatus, undefined);
    const refundPlan = async sale => {
      const data={kind:"return",items:[{itemId:sale.items[0].id}]};
      const plan=await call("POST","/sales-orders/"+sale.id+"/refund/preview",data,boss.token);
      return {plan,data:{...data,requestKey:randomUUID(),reason:"确认已办理退货退款",confirmed:true,reviewVersion:plan.reviewVersion}};
    };
    const firstReturn=await refundPlan(first.sale);
    assert.equal(firstReturn.plan.items[0].effect,"reverse");
    assert.equal(firstReturn.plan.items[0].earning,17.52);
    const saleRecord=await call("GET","/sales-orders/"+first.sale.id+"/record",{},sales.token);
    assert.equal(saleRecord.agentSources[0].earnings,undefined);
    assert.equal(saleRecord.agentSources[0].markup,undefined);
    assert.equal(saleRecord.customerRequestId,first.order.id);
    await call("POST","/sales-orders/"+first.sale.id+"/refund",firstReturn.data,boss.token);
    assert.equal((await storeSold()).list[0].earningStatus, "reversed");
    await settle([first.entry.id], boss.token, 409);
    assert.equal((await entries()).summary.pendingAmount, 0);
    assert.equal((await orderList({ orderId: first.order.id })).list[0].earningStatus, "reversed");
    const second = await makeSale(13.26);
    const beforeSettle=await refundPlan(second.sale);
    assert.equal(beforeSettle.plan.items[0].effect,"reverse");
    await settle([second.entry.id], sales.token, 403);
    assert.equal((await settle([second.entry.id])).settled, 1);
    await settle([second.entry.id], boss.token, 409);
    const afterSettle=await refundPlan(second.sale);
    assert.equal(afterSettle.plan.items[0].effect,"offset");
    assert.equal(afterSettle.plan.items[0].earning,13.26);
    assert.notEqual(beforeSettle.plan.reviewVersion,afterSettle.plan.reviewVersion);
    await call("POST","/sales-orders/"+second.sale.id+"/refund",beforeSettle.data,boss.token,409);
    await call("POST","/sales-orders/"+second.sale.id+"/refund",afterSettle.data,boss.token);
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

  await t.test("转账逐个收款人核对，同名代理不能跨人抵扣，财务并发标记只完成一个批次", async () => {
    const manager = await session({ role: "manager" });
    const finance = await session({ role: "finance" });
    const other = await session();
    await call("POST", "/agent/applications", { name: "验证代理", region: "广东省", phone: fixturePhone, agreed: true }, other.token);
    const candidate = (await call("GET", "/admin/agent-applications", {}, boss.token)).list.find(a => a.id === other.user.id);
    await call("POST", "/admin/agent-applications/" + candidate.id + "/review", {
      version: candidate.version, approve: true, markupMax: 88, remark: "审核通过"
    }, boss.token);
    const debit = (await entries({ status: "pending" })).list[0];
    const another = await makeSale(55.50, other.token);
    assert.equal((await entries({ orderId: debit.orderId }, other.token)).total, 0);
    assert.equal((await orderList({ orderId: another.order.id })).total, 0);
    const path = "/admin/agent-earnings";
    const list = (data, token = finance.token, expected) => call("GET", path, data, token, expected);
    const quote = (ids, token = finance.token, expected) => call("POST", path + "/preview", { ids }, token, expected);
    const check = (revision, token = finance.token, expected) => call("POST", path + "/check", { revision }, token, expected);
    await list({}, sales.token, 403);
    await quote([another.entry.id], manager.token, 403);
    await quote([another.entry.id], other.token, 403);
    await quote([another.entry.id, another.entry.id.toUpperCase()], finance.token, 400);
    await call("POST", path + "/preview", { ids: [another.entry.id], net: 0 }, finance.token, 400);
    const mixed = [another.entry.id, debit.id];
    const invalid = await quote(mixed);
    assert.equal(invalid.agents, 2);
    assert.equal(invalid.net, 42.24);
    assert.equal(invalid.allowed, false);
    await settle(mixed, finance.token, 409);
    const credit = await makeSale(22.87);
    const missing = await quote([credit.entry.id]);
    assert.equal(missing.missing, 1);
    assert.equal(missing.groups[0].remaining, 13.26);
    await settle([credit.entry.id], finance.token, 409);
    const scoped = await list({ agentId: customer.user.id, status: "pending" }, manager.token);
    assert.equal(scoped.agentName, "验证代理");
    assert.deepEqual(scoped.summary, { settledAmount: 13.26, pendingAmount: 9.61, agents: 1, deductions: 13.26 });
    assert.equal(scoped.total, 2);
    const search = await list({ keyword: credit.order.id.replaceAll("-", "").slice(-8).toUpperCase() });
    assert.equal(search.list[0].id, credit.entry.id);
    assert.equal((await list({ orderId: another.order.id })).total, 1);
    const ids = [...mixed, credit.entry.id];
    const preview = await quote(ids);
    const second = await quote([...ids].reverse(), boss.token);
    assert.equal(preview.allowed, true);
    assert.equal(preview.credit, 78.37);
    assert.equal(preview.net, 65.11);
    assert.deepEqual(preview.groups.map(g => g.net).sort((a, b) => a - b), [9.61, 55.5]);
    assert.ok(preview.groups.every(g => g.name === "验证代理" && !JSON.stringify(g).includes(fixturePhone)));
    assert.notEqual(preview.revision, second.revision);
    assert.equal((await check(preview.revision)).state, "unknown");
    await check(preview.revision, manager.token, 403);
    const reason = "标记 3 笔已转账";
    await call("POST", path + "/settle", { ids, reason, revision: second.revision }, finance.token, 409);
    await call("POST", path + "/settle", { ids, reason, revision: preview.revision, amount: 0 }, finance.token, 400);
    const mark = (token, revision) => app.inject({
      method: "POST", url: "/api/v1" + path + "/settle", headers: { authorization: "Bearer " + token },
      payload: { ids, reason, revision }
    });
    const results = await Promise.all([mark(finance.token, preview.revision), mark(boss.token, second.revision)]);
    assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
    const [winner, otherUser] = results[0].statusCode === 200 ? [finance.token, boss.token] : [boss.token, finance.token];
    const result = results.find(r => r.statusCode === 200).json().data;
    assert.equal(result.settled, 3);
    assert.deepEqual(await check(result.revision, winner), { state: "committed", settled: 3 });
    assert.equal((await check(result.revision, otherUser)).state, "unknown");
    assert.equal((await list({ status: "pending" })).total, 0);
    const matched = (await list({ status: "settled" })).list.filter(row => ids.includes(row.id));
    assert.equal(matched.length, 3);
    assert.ok(matched.every(row => row.settledName && row.settlementNo === result.revision.slice(-10).toUpperCase()));
    assert.equal((await entries()).summary.pendingAmount, 0);
    assert.equal((await entries()).summary.settledAmount, 22.87);
    const { rows: [audit] } = await owner.query(
      "SELECT count(*) n, count(DISTINCT request_id) batches FROM audit_logs WHERE after_data->>'batch'=$1 AND reason=$2",
      [result.revision, reason]);
    assert.deepEqual(audit, { n: "3", batches: "1" });
    const extra = await makeSale(20);
    const stale = await quote([extra.entry.id]);
    await refund(extra.sale);
    assert.equal((await mark(finance.token, stale.revision)).statusCode, 409);
    assert.equal((await check(stale.revision)).state, "unknown");
  });

  await t.test("转账登记成功但响应丢失，原账号从我的找回原批次，核对后工作台撤下提示", async sub => {
    const { openPage, tap } = require("./page-driver");
    const finance = await session({ role: "finance" });
    const receipt = await makeSale(18.42);
    const storage = new Map();
    const route = "packages/staff/agents/settlement";
    const open = (path, person = finance) => openPage(sub, { app, token:person.token, route:path, storage });
    const batch = await open(route);
    const request = batch.wx.request;
    batch.wx.request = options => request(options.url.endsWith("/agent-earnings/settle")
      ? { ...options, success: () => options.fail({ errMsg:"request:fail timeout" }) } : options);
    batch.page.onToggle(tap({id:receipt.entry.id}));
    await batch.page.onPreview();
    const { revision } = batch.page.data.sheet;
    const saving = batch.page.onSettle();
    await batch.idle();
    batch.confirm();
    await saving;
    const writes = batch.requests.filter(r => r.url.endsWith("/agent-earnings/settle"));
    assert.equal(writes.length,1);
    assert.equal(writes[0].status,200);
    assert.equal(batch.page.data.receipt.revision,revision);
    batch.page.onHide();

    const profile = "packages/staff/profile/index", home = "packages/staff/dashboard/index";
    const other = await open(profile,boss);
    assert.deepEqual(other.page.data.urgent,[]);
    other.page.onHide();
    const board = await open(home);
    const recover = board.page.data.urgent.find(item => item.key === "pendingSettlement");
    assert.equal(recover.tool,"agentSettle");
    assert.ok(board.page.data.badges.agentSettle);
    assert.doesNotMatch(JSON.stringify(recover),new RegExp(revision+"|18[.]42|"+receipt.entry.id));
    board.page.onHide();
    const account = await open(profile);
    assert.equal(account.page.data.urgent[0].key,"pendingSettlement");
    account.page.onVerify(tap({key:"pendingSettlement"}));
    const reopened = await account.follow(route);
    assert.equal(reopened.page.data.receipt.revision,revision);
    await reopened.page.onCheck();
    assert.equal(reopened.page.data.receipt,null);
    reopened.page.$back();
    await reopened.follow(profile);
    assert.deepEqual(account.page.data.urgent,[]);
    assert.equal(account.requests.filter(r => r.url.endsWith("/agent-earnings/check")).length,1);
    assert.ok(!account.requests.some(r => r.url.endsWith("/agent-earnings/settle")));
    await board.page.onShow();
    assert.deepEqual(board.page.data.urgent,[]);
    const result = await owner.query("SELECT count(*) n FROM audit_logs WHERE after_data->>'batch'=$1",[revision]);
    assert.equal(result.rows[0].n,"1");
  });
};

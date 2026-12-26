const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

module.exports = async function contactFlow(t, { call, app, owner, session, customer, sales, boss, fixturePhone }) {
  const buyer = await session(), other = await session(), finance = await session({ role: "finance" });
  const { rows: [device, another] } = await owner.query(`
    UPDATE units SET share_flags=share_flags||'{"showInShop":true}',retail=1050.25
     WHERE id IN (SELECT id FROM units WHERE status='in_stock' AND share_flags->>'shareAgent'='true'
       AND attributes->>'color'='测试银灰' ORDER BY id LIMIT 2) RETURNING id`);
  const unitId = device.id;
  const getUnit = (headers = {}) => call("GET", "/shop/units/" + unitId, {}, buyer.token, 200, headers);
  const check = (requestKey, token = buyer.token, expected) => call("POST", "/shop/requests/reconcile", { requestKey }, token, expected);
  const cards = (query = {}, token = buyer.token, expected) => call("GET", "/shop/requests", { view: "cards", ...query }, token, expected);
  const follow = (query = {}, token = sales.token, expected) => call("GET", "/customer-requests", { view: "cards", ...query }, token, expected);
  const consult = (data, expected, token = buyer.token) => call("POST", "/shop/consults", data, token, expected);
  const appointment = (data, expected) => call("POST", "/shop/appointments", data, buyer.token, expected);
  const unit = await getUnit();
  const content = "想了解这台机器的电池和保修";
  const form = { unitId, content, requestKey: randomUUID(), name: "意向顾客", phone: fixturePhone };
  const options = await call("GET", "/shop/contact-options");
  let consultation, booking, linked;

  await t.test("填写期间换价检查回滚，旧编号和回执按账号隔离，重复提交只写一次", async () => {
    assert.match(unit.contactVersion, /^[a-f0-9]{64}$/);
    await consult({ ...form, price: 10 }, 400);
    await consult({ ...form, contactVersion: "123" }, 400);
    await owner.query("UPDATE units SET retail=retail+1 WHERE id=$1", [another.id]);
    assert.equal((await getUnit()).contactVersion, unit.contactVersion);
    await owner.query("UPDATE units SET retail=retail+1,price_version=price_version+1 WHERE id=$1", [unitId]);
    await consult({ ...form, contactVersion: unit.contactVersion }, 409);
    assert.equal((await cards()).total, 0);
    const quoted = await getUnit();
    const data = { ...form, contactVersion: quoted.contactVersion };
    const [first, replay] = await Promise.all([consult(data), consult(data)]);
    assert.equal(first.id, replay.id);
    assert.equal(first.unit.price, 1051.25);
    assert.equal(first.timeline.length, 1);
    assert.equal(first.unit.color, "测试银灰");
    assert.equal(first.unit.grade, "");
    assert.equal(first.unit.priceType, "retail");
    assert.equal(first.canCancel, true);
    assert.equal(first.shareId, undefined);
    assert.equal(first.requestKey, undefined);
    consultation = first;
    await consult({ ...data, content: "冲突内容" }, 409);
    assert.deepEqual(await check(form.requestKey, other.token), { state: "closed" });
    await consult(data, 409, other.token);
    await check(form.requestKey, null, 401);
    await check("bad", buyer.token, 400);
    await call("POST", "/shop/requests/reconcile", { requestKey: form.requestKey, ownerId: buyer.user.id }, buyer.token, 400);
    assert.deepEqual(await check(form.requestKey), { state: "committed", id: first.id, kind: "consult" });
    await call("GET", "/shop/requests/" + first.id, {}, other.token, 404);
    await call("GET", "/customer-requests/" + first.id, {}, finance.token, 403);
    await follow({}, finance.token, 403);
    await cards({ ownerId: buyer.user.id }, other.token, 400);
    await cards({ focus: "broken" }, other.token, 400);
    await cards({ date: "2026-02-30" }, other.token, 400);
    await cards({ pageSize: 101 }, other.token, 400);
  });

  await t.test("核对与提交同时到达时，结果只有一条真实记录或不可再使用的空编号", async () => {
    const bare = { requestKey: randomUUID(), phone: fixturePhone, content: "不指定设备" };
    const [answer, response] = await Promise.all([check(bare.requestKey, other.token), app.inject({
      method: "POST", url: "/api/v1/shop/consults", headers: { authorization: "Bearer " + other.token }, payload: bare,
    })]);
    const final = await check(bare.requestKey, other.token);
    assert.deepEqual(final, answer);
    assert.equal(response.statusCode, final.state === "closed" ? 409 : 200);
    assert.equal((await cards({}, other.token)).total, final.state === "closed" ? 0 : 1);
    const noUnit = await consult({ ...bare, requestKey: randomUUID() }, 200, other.token);
    assert.equal(noUnit.unit, null);
    assert.equal((await cards({}, other.token)).list[0].unit, undefined);
  });

  await t.test("今日预约、搜索和卡片按角色过滤，服务端检查日期、时段和预约状态", async () => {
    assert.ok(options.timeSlots.length);
    const data = { ...form, date: options.minDate, timeSlot: options.timeSlots[0], requestKey: randomUUID() };
    await appointment({ ...data, date: "2025-02-29" }, 400);
    await appointment({ ...data, date: "2099-12-31" }, 400);
    await appointment({ ...data, timeSlot: "不存在的预约时段" }, 400);
    booking = await appointment(data);
    assert.equal(booking.kind, "appointment");
    assert.equal(booking.date, options.minDate);
    assert.deepEqual(await check(data.requestKey), { state: "committed", kind: "appointment", id: booking.id });
    const current = await cards({ focus: "today" });
    assert.equal(current.today, options.minDate);
    assert.equal(current.total, 1);
    assert.equal(current.list[0].id, booking.id);
    assert.deepEqual(current.summary, { new: 2, active: 2, today: 1, locked: 0 });
    assert.deepEqual((await cards({ focus: "active" })).counts, { consult: 1, appointment: 1 });
    const page = await cards({ keyword: "保修", page: 1, pageSize: 1 });
    assert.equal(page.total, 2);
    assert.equal(page.list.length, 1);
    assert.notEqual(page.list[0].id, (await cards({ keyword: "保修", page: 2, pageSize: 1 })).list[0].id);
    assert.equal((await cards({ keyword: "保修" }, other.token)).total, 0);
    assert.equal((await cards({ keyword: "%" })).total, 0);
    assert.equal((await cards({ keyword: fixturePhone })).total, 0);
    assert.equal((await cards({ keyword: booking.id.toUpperCase() })).total, 1);
    assert.equal((await cards({ keyword: unit.name })).total, 2);
    assert.equal((await cards({ status: "confirmed" })).total, 0);
    assert.equal((await cards({ date: options.maxDate })).total, 0);
    for (const key of ["name", "phone", "phoneTail", "timeline", "ownerId", "agentBase", "shareId", "source"])
      assert.ok(!(key in page.list[0]), key);
    assert.equal(page.list[0].unit.color, "测试银灰");
    const staff = await follow({ date: options.minDate, keyword: "意向顾客" });
    assert.equal(staff.list[0].phoneTail, fixturePhone.slice(-4));
    assert.equal(staff.list[0].phone, undefined);
    assert.equal(staff.list[0].name, "意向顾客");
    assert.equal((await follow({ keyword: fixturePhone, kind: "appointment" })).total, 1);
    const status = "/customer-requests/" + booking.id + "/status";
    const patch = { requestKey: randomUUID(), version: booking.version, reason: "门店已与顾客核对", status: "confirmed" };
    await call("PATCH", status, { ...patch, unknown: "value" }, sales.token, 400);
    await call("PATCH", status, { ...patch, status: "contacted" }, sales.token, 409);
    const accepted = await call("PATCH", status, patch, sales.token);
    assert.deepEqual(await call("PATCH", status, patch, sales.token), accepted);
    assert.equal((await cards({ status: "confirmed" })).total, 1);
    assert.equal((await cards({ focus: "today" })).total, 1);
    const read = await call("GET", "/shop/requests/" + booking.id, {}, buyer.token);
    assert.equal(read.timeline.length, 2);
    assert.ok(!JSON.stringify(read).includes(patch.reason));
    const staffDetail = await call("GET", "/customer-requests/" + booking.id, {}, sales.token);
    assert.equal(staffDetail.timeline[1].note, patch.reason);
    assert.equal(staffDetail.phone, fixturePhone);
    await call("PATCH", status, { ...patch, version: accepted.version, requestKey: randomUUID(), status: "completed" }, sales.token);
    assert.equal((await cards({ focus: "today" })).total, 0);
    const cancel = { requestKey: randomUUID(), reason: "取消预约", version: accepted.version };
    await call("PATCH", "/shop/requests/" + booking.id + "/cancel", cancel, buyer.token, 409);
  });

  await t.test("内部跟进备注单独授权、同内容重发、冲突版本和审计，顾客时间线无痕", async () => {
    const path = "/customer-requests/" + consultation.id + "/notes";
    const requestKey = randomUUID(), content = "内部联系情况，仅供接班同事查看";
    const post = (token = sales.token, data = {}, status) =>
      call("POST", path, { requestKey, version: consultation.version, content, ...data }, token, status);
    const list = (token = sales.token, data = {}, status) => call("GET", path, data, token, status);
    await list(buyer.token, {}, 403);
    await list(finance.token, {}, 403);
    await post(finance.token, {}, 403);
    await post(buyer.token, {}, 403);
    await post(sales.token, { content: " " }, 400);
    await post(sales.token, { content: "长".repeat(1001) }, 400);
    await post(sales.token, { actorId: boss.user.id }, 400);
    await list(boss.token, { pageSize: 51 }, 400);
    await post(sales.token, { version: 3 }, 409);
    const [note, repeat] = await Promise.all([post(), post()]);
    assert.deepEqual(note, repeat);
    assert.deepEqual(Object.keys(note).sort(), ["content", "id", "operator", "time"]);
    await post(sales.token, { content: "改动已保存备注" }, 409);
    await post(boss.token, { requestKey: randomUUID(), content: "交接确认" });
    const first = await list(sales.token, { pageSize: 1 }), second = await list(boss.token, { pageSize: 1, page: 2 });
    assert.equal(first.total, 2);
    assert.notEqual(first.list[0].id, second.list[0].id);
    assert.ok([first.list[0].id, second.list[0].id].includes(note.id));
    const customerView = await call("GET", "/shop/requests/" + consultation.id, {}, buyer.token);
    assert.equal(customerView.timeline.length, consultation.timeline.length);
    assert.equal(customerView.updatedAt, consultation.updatedAt);
    assert.equal(customerView.version, consultation.version);
    for (const view of [customerView, await cards(), await follow(), await call("GET", "/shop/requests", {}, buyer.token)])
      assert.ok(!JSON.stringify(view).includes(content));
    assert.equal((await follow({ keyword: content })).total, 0);
    const audit = await owner.query("SELECT * FROM audit_logs WHERE action='新增顾客跟进备注' AND object_id=$1", [consultation.id]);
    assert.equal(audit.rowCount, 2);
    assert.ok(!JSON.stringify(audit.rows).includes(content));
  });

  await t.test("跟进人短时撤销、过期版本、他人撤销与取消，以及代理分享快照和时限", async () => {
    const path = "/customer-requests/" + consultation.id + "/status";
    const change = { requestKey: randomUUID(), version: 1, status: "contacted", reason: "跟进状态变更" };
    const updated = await call("PATCH", path, change, sales.token);
    const undo = { ...change, requestKey: randomUUID(), status: "new", version: updated.version, undoOf: change.requestKey };
    await call("PATCH", path, undo, boss.token, 409);
    const original = await call("PATCH", path, undo, sales.token);
    assert.equal(original.status, "new");
    await call("PATCH", path, { ...change, requestKey: randomUUID() }, sales.token, 409);
    await call("PATCH", "/shop/requests/" + consultation.id + "/cancel", {
      version: original.version, requestKey: randomUUID(), reason: "取消这次咨询",
    }, buyer.token);
    assert.equal((await cards({ focus: "active" })).total, 0);
    const link = await call("POST", "/share/links", { unitId, channel: "agent" }, customer.token);
    const headers = { "X-Channel": link.shareId };
    linked = await getUnit(headers);
    assert.equal(linked.priceType, "agent");
    const order = { ...form, requestKey: randomUUID(), contactVersion: (await getUnit()).contactVersion };
    await call("POST", "/shop/orders", order, buyer.token, 409, headers);
    assert.equal((await cards({ focus: "locked" })).total, 0);
    const created = await call("POST", "/shop/orders", { ...order, contactVersion: linked.contactVersion }, buyer.token, 200, headers);
    assert.equal(created.agentOrder.sharePrice, linked.price);
    assert.equal((await cards({ focus: "locked" })).list[0].agentOrder.sharePrice, linked.price);
    assert.equal((await check(order.requestKey)).id, created.id);
    const remaining = Date.parse(created.agentOrder.lockExpiresAt) - Date.parse(created.createdAt);
    assert.equal(remaining, options.lockMinutes * 60000);
    await call("PATCH", "/shop/requests/" + created.id + "/cancel", {
      requestKey: randomUUID(), version: created.version, reason: "取消本次保留",
    }, buyer.token);
    assert.equal((await cards({ focus: "locked" })).total, 0);
    assert.equal((await getUnit()).price, 1051.25);
  });
};

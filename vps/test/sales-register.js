const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const sharp = require("sharp");
const { openPage, tap } = require("./page-driver");

module.exports = async function salesRegister(t, { app, call, owner, boss, sales, warehouse, customer, upload, fixturePhone }) {
  const initial = "2024-02-28", refundDay = "2024-02-29", later = "2024-03-01";
  const ref = "跨日交易";
  const records = (mode, query = {}, token = sales.token, code) =>
    call("GET", "/sales/register", { mode, keyword: ref, ...query }, token, code);
  const day = date => ({ from: date, to: date });
  const { rows: [actor] } = await owner.query("SELECT inbound_operator_id FROM units LIMIT 1");
  const { rows: units } = await owner.query(`
    INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,inbound_operator_id,template_snapshot,
      serial_no,sold_archived_at) SELECT 'iphone-air','sold','used',600,1500,800,900,$1,'{"fields":[]}',
      'REG-SOLD-'||j,CASE WHEN j=3 THEN now() END FROM generate_series(1,3) j RETURNING id,serial_no`, [actor.inbound_operator_id]);
  async function sale(at, method, seller, entries) {
    const id = randomUUID(), no = "SO" + id.replaceAll("-", "");
    const total = entries.reduce((n, [,price]) => n + Math.round(price * 100), 0) / 100;
    await owner.query(`INSERT INTO sales_orders(id,no,seller_id,pay_method,customer,phone,remark,amount,cost_total,
      request_key,request_hash,created_at) VALUES ($1,$2,$3,$4,'独立顾客',$5,'收款私密备注',$6,$7,$1::uuid::text,repeat('f',64),$8)`,
      [id, no, seller.user.id, method, fixturePhone, total, entries.length * 600, at + "+08"]);
    const items = [];
    for (const [i, price] of entries) {
      const itemId = randomUUID();
      await owner.query(`INSERT INTO sales_items(id,order_id,unit_id,model_id,name,spec,store,price,cost,price_version,channel)
        VALUES ($1,$2,$3,'iphone-air',$4,$5,'隔离门店',$6,600,1,'retail')`,
        [itemId, id, units[i].id, ref + (i+1), i === 0 ? "256G 白色" : "512G 黑色", price]);
      items.push(itemId);
    }
    return { id, no, items };
  }
  const first = await sale(initial + " 23:59:59", "现金", sales, [[0,2100.15],[1,1110.50]]);
  for (const [kind, hhmm, amount] of [["adjustment","00:00:00",20.05],["return","23:59:59",2080.10]]) {
    const id = randomUUID();
    await owner.query(`INSERT INTO sales_refunds(id,order_id,operator_id,reason,kind,amount,request_key,request_hash,created_at)
      VALUES ($1,$2,$3,'退货内部说明',$4,$5,$1::uuid::text,repeat('e',64),$6)`, [id, first.id, boss.user.id, kind, amount, refundDay + " " + hhmm + "+08"]);
    await owner.query("INSERT INTO sales_refund_items(refund_id,sale_item_id,amount,cost_reversal) VALUES ($1,$2,$3,$4)",
      [id, first.items[0], amount, kind === "return" ? 600 : 0]);
  }
  const again = await sale(later + " 00:00:00", "微信", boss, [[0,2099.95]]);
  const archived = await sale(later + " 00:00:01", "微信", boss, [[2,880.66]]);
  const png = await sharp({ create: { width: 128, height: 128, channels: 3, background: "#555555" } }).png().toBuffer();
  const file = await upload(png, "internal", { mediaType: "image", bizType: "sales_receipt" });
  await call("POST", "/sales-orders/" + first.id + "/receipts", { reason: "补传凭证", receipts: [{ fileId: file.fileId }] }, boss.token);

  await t.test("按成交日回算所有后续退款，按收退款发生日核对跨日现金流，时区和分位与经营报表一致", async () => {
    const orders = await records("orders", day(initial));
    assert.deepEqual(orders.summary, { qty: 2, returned: 1, gross: 3210.65, refund: 2100.15, net: 1110.5 });
    assert.equal(orders.total, 1);
    assert.equal(orders.list[0].id, first.id);
    assert.equal(orders.list[0].status, "partially_refunded");
    assert.equal(orders.list[0].receiptCount, 1);
    assert.equal((await records("orders", day(refundDay))).total, 0);
    const payments = await records("events", day(initial));
    assert.deepEqual(payments.summary, { qty: 2, returned: 0, gross: 3210.65, refund: 0, net: 3210.65 });
    const refunds = await records("events", day(refundDay));
    assert.deepEqual(refunds.summary, { qty: 0, returned: 1, gross: 0, refund: 2100.15, net: -2100.15 });
    assert.deepEqual(refunds.list.map(x => [x.status, x.net, x.orderId]), [["return",-2080.1,first.id],["adjustment",-20.05,first.id]]);
    assert.deepEqual(refunds.counts, { all: 2, return: 1, adjustment: 1 });
    assert.equal((await records("events", { status: "adjustment", method: "现金" })).summary.net, -20.05);
    assert.equal((await records("events", { ...day(later), sellerId: boss.user.id })).summary.net, 2980.61);
    for (const date of [initial,refundDay,later]) {
      const { rows: [value] } = await owner.query(`
        SELECT sum(amount)::text AS net,sum(refund)::text AS refund FROM report_sales_events(
          $1::date::timestamp AT TIME ZONE 'Asia/Shanghai',($1::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')`, [date]);
      const { summary } = await records("events", day(date));
      assert.equal(summary.net, Number(value.net));
      assert.equal(summary.refund, Number(value.refund));
    }
    const allOrders = await records("orders");
    assert.equal(allOrders.summary.net, (await records("events")).summary.net);
    assert.deepEqual((await records("orders", { page: 2, pageSize: 1 })).list, [allOrders.list[1]]);
    assert.deepEqual((await records("orders", { status: "paid" })).counts, { all: 3, partially_refunded: 1, paid: 2 });
    assert.equal((await records("orders", { receipt: "missing" })).total, 2);
    assert.equal((await records("orders", { receipt: "has" })).total, 1);
    assert.equal((await records("orders", { keyword: "独立顾客" })).total, 3);
    assert.equal((await records("orders", { keyword: first.no.slice(-14) })).list[0].id, first.id);
    assert.doesNotMatch(JSON.stringify(allOrders), new RegExp("独立顾客|收款私密备注|退货内部说明|cost|phone|requestKey|" + fixturePhone + "|" + file.fileId));
  });

  await t.test("已售和归档只认最新成交，按日仍保留原快照，允许扫码并只回脱敏串码", async () => {
    const sold = await records("sold", {}, boss.token);
    assert.equal(sold.total, 2);
    assert.deepEqual(sold.counts, { sold: 2, archived: 1 });
    assert.deepEqual(sold.list.map(row => row.orderId), [again.id, first.id]);
    assert.equal((await records("archived")).list[0].orderId, archived.id);
    assert.equal((await records("sold", { ...day(initial), keyword: units[0].serial_no })).total, 0);
    assert.equal((await records("sold", { keyword: units[0].serial_no })).list[0].orderId, again.id);
    const past = await records("day", day(initial));
    assert.equal(past.total, 2);
    assert.equal(past.list.find(row => row.unitId === units[0].id).returned, true);
    assert.deepEqual(past.summary, (await records("orders", day(initial))).summary);
    assert.doesNotMatch(JSON.stringify(sold), /REG-SOLD|serialNo|imei1|内部|cost/);
    assert.match(sold.list[0].serialMasked, /\*{4}/);
    assert.equal((await records("sold", { keyword: "苹果 跨日交易 白色" })).total, 1);
    await records("orders", {}, warehouse.token, 403);
    await records("events", {}, customer.token, 403);
    await records("day", {}, boss.token, 400);
    await records("sold", { receipt: "has" }, boss.token, 400);
    for (const q of [{ mode: "raw" }, { from: "2024-02-30" }, { from: later, to: initial }, { sellerId: "x" },
      { status: "return" }, { method: "other" }, { pageSize: 101 }, { arbitrary: "field" }])
      await records("orders", q, boss.token, 400);
  });

  await t.test("销售总表切换实际收退款、按原单及凭证筛选、核对跳转，迟到响应不会覆盖新筛选", async t => {
    const { page, wx, idle, copied, navigation, toasts, load } = await openPage(t, {
      app, call, token: boss.token, route: "packages/staff/sales/list", query: { ...day(refundDay), mode: "events" }
    });
    assert.equal(page.data.total, 2);
    assert.equal(page.data.list[1].hour, "00:00");
    assert.equal(page.data.list[0].originalDay, initial);
    assert.equal(page.data.list[0].label, "退货退款");
    assert.equal(page.data.summary.net, -2100.15);
    page.onCopy(tap({ index: 0 }));
    assert.equal(copied[0], first.no);
    page.onSale(tap({ id: page.data.list[0].orderId }));
    assert.equal(navigation.pop(), "/packages/staff/sales/detail?id=" + first.id);
    page.togglePrivacy();
    assert.equal(page.data.privacy, true);
    await page.onOpenFilter();
    page.onDate(tap({ key: "from" }, later));
    page.onApply();
    assert.equal(page.data.panel, true);
    assert.equal(toasts.pop(), "开始日期不能晚于结束日期");
    page.onCloseFilter();
    assert.equal(page.data.filter.from, refundDay);
    await page.onOpenFilter();
    const index = page.data.sellers.findIndex(s => s.id === sales.user.id);
    assert.ok(index > 0, "应列出销售员");
    page.onSeller(tap({}, index));
    page.onChoice(tap({ key: "method", value: "现金" }));
    page.onChoice(tap({ key: "receipt", value: "has" }));
    await page.onApply();
    assert.equal(page.data.tags.length, 4);
    assert.equal(page.data.total, 2);
    const send = wx.request;
    let deferred;
    wx.request = opts => { deferred = () => send(opts); };
    const old = page.onStatus(tap({ key: "return" }));
    wx.request = send;
    await page.onStatus(tap({ key: "adjustment" }));
    deferred();
    await old;
    assert.equal(page.data.summary.net, -20.05);
    assert.equal(page.data.list[0].label, "差价退款");
    await page.onMode(tap({ mode: "orders" }));
    assert.equal(page.data.status, "all");
    assert.equal(page.data.total, 0);
    await page.onRemoveTag(tap({ key: "date" }));
    assert.equal(page.data.total, 1);
    assert.equal(page.data.summary.net, 1110.50);
    page.onRelated();
    assert.match(navigation.pop(), /^\/packages\/staff\/sales\/units\?method=[^&]*&sellerId=[a-f0-9-]+$/);
    const { ranges, rangeText } = load("utils/store-dates");
    assert.equal(ranges("2024-03-01").at(-1).to, refundDay);
    assert.equal(ranges("2025-01-02")[3].from, "2024-12-27");
    assert.equal(rangeText(day(refundDay), ranges("2024-03-01")), "昨天");
    page.onHide();
    await page.onShow();
    await idle();
    assert.equal(page.data.list[0].orderId, first.id);
  });

  await t.test("已售页支持内部标签、序列号和归档，扫码内容不写入视图或路由", async t => {
    const { page, wx, load, navigation } = await openPage(t, {
      app, call, token: boss.token, route: "packages/staff/sales/units", query: day(later)
    });
    assert.equal(page.data.total, 1);
    const code = load("utils/device-label-code").encodeDeviceLabel(units[0].id);
    wx.scanCode = options => options.success({ result: code });
    await page.onScan();
    assert.equal(page.data.list[0].orderId, again.id);
    assert.ok(!JSON.stringify(page.data).includes(code));
    page.onUnit(tap({ id: page.data.list[0].unitId }));
    assert.equal(navigation.pop(), "/packages/staff/inventory/detail?id=" + units[0].id);
    await page.onMode(tap({ mode: "archived" }));
    assert.equal(page.data.total, 0);
    await page.onClearSearch();
    assert.equal(page.data.total, 1);
    assert.equal(page.data.list[0].orderId, archived.id);
    wx.scanCode = options => options.success({ result: units[2].serial_no });
    await page.onScan();
    assert.equal(page.data.total, 1);
    assert.ok(!JSON.stringify(page.data).includes(units[2].serial_no));
    page.onRelated();
    assert.equal(navigation.pop(), "/packages/staff/sales/list?from=" + later + "&to=" + later);
    page.onInput(tap({}, "不匹配"));
    page.onInput(tap({}, "跨日交易 黑色"));
    await page.onSearch();
    assert.equal(page.data.total, 1);
    assert.equal(page.data.scanned, false);
  });
};

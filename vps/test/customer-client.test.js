const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const config = {
  backend: "vps", gatewayBaseUrl: "https://customer.invalid", brand: { name: "数码门店" },
  storageKeys: { channel: "ch", user: "u", token: "t" }
};
const shop = {}, customerRequest = {};
require.cache[require.resolve("../../miniprogram/config/index")] = { loaded: true, exports: config };
require.cache[require.resolve("../../miniprogram/api/index")] = { loaded: true, exports: { shop, customerRequest } };
require.cache[require.resolve("../../miniprogram/utils/track")] = { loaded: true, exports: { pageView() {} } };
const auth = require("../../miniprogram/utils/auth");
const receipt = require("../../miniprogram/utils/contact-receipt");
const { ROUTES } = require("../../miniprogram/utils/router");
const fields = require("../../miniprogram/packages/shop/consult/form");
const unitId = randomUUID();
const phone = "199" + String(randomBytes(4).readUInt32BE() % 100000000).padStart(8, "0");
const version = () => randomBytes(32).toString("hex");
const options = {
  minDate: "2026-12-29", maxDate: "2027-01-22", timeSlots: ["上午（门店确认）", "下午（门店确认）"], lockMinutes: 25
};
const stock = { id: unitId, name: "在售设备", price: 1350.5, priceType: "retail", contactVersion: version(), stamp: version() };
const tap = dataset => ({ currentTarget: { dataset } });
const input = (field, value) => ({ ...tap({ field }), detail: { value } });

function device(t, path = "shop/consult/index", query = { unitId }, role = "customer") {
  const store = new Map(), modals = [], links = [];
  const app = { globalData: { privacy: false }, setPrivacy(value) { this.globalData.privacy = value; } };
  const user = { id: randomUUID(), role };
  let page;
  global.wx = {
    getStorageSync: key => store.get(key),
    setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: key => store.delete(key),
    pageScrollTo() {}, hideKeyboard() {}, showToast() {}, stopPullDownRefresh() {},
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
  const load = () => {
    const file = require.resolve("../../miniprogram/packages/" + path);
    delete require.cache[file];
    require(file);
    page.onLoad(query);
    return page;
  };
  shop.contactOptions = async () => options;
  shop.unit = async () => stock;
  load();
  t.after(() => {
    page.onUnload();
    for (const name of ["wx", "getApp", "Page"]) delete global[name];
    for (const key of Object.keys(shop)) delete shop[key];
    for (const key of Object.keys(customerRequest)) delete customerRequest[key];
  });
  return { page, store, user, modals, links, reopen() { page.onUnload(); return load(); } };
}

test("到店日历跨年并遵守服务端最晚日期，显示简化时段但提交原文，店铺自定义时段保留", () => {
  const { days, slots } = fields.schedule(options);
  assert.deepEqual(days.map(x => x.day), ["12/29", "12/30", "12/31", "1/1", "1/2", "1/3"]);
  assert.equal(days[3].label, "周五");
  assert.equal(slots[1].label, "下午");
  assert.equal(slots[1].value, options.timeSlots[1]);
  const short = fields.schedule({ ...options, maxDate: "2026-12-30", timeSlots: ["中午 13:00 至 14:00"] });
  assert.equal(short.days.length, 2);
  assert.equal(short.slots[0].label, "中午 13:00 至 14:00");
  assert.throws(() => fields.schedule({ ...options, timeSlots: [] }));
});

test("提交咨询前本地只存编号，断网后重开只查原提交，换账号后撤下旧快照和联系人", async t => {
  const { page, store, user, reopen, links } = device(t);
  await page.onShow();
  page.onPreset(tap({ index: 1 }));
  assert.equal(page.data.presets[1].selected, true);
  page.onPreset(tap({ index: 1 }));
  assert.equal(page.data.form.content, "");
  await page.onSubmit();
  assert.ok(page.data.alerts.phone);
  page.onInput(input("phone", phone));
  page.onInput(input("content", "请确认售后时间"));
  let writes = 0, payload;
  shop.consult = async data => { payload = data; writes++; throw Error("连接断开"); };
  await Promise.all([page.onSubmit(), page.onSubmit()]);
  assert.equal(writes, 1);
  assert.equal(payload.contactVersion, stock.contactVersion);
  assert.equal(payload.price, undefined);
  const row = [...store.values()].find(item => item?.requestKey);
  assert.deepEqual(Object.keys(row).sort(), ["at", "kind", "requestKey"]);
  assert.equal(receipt.read(user).requestKey, payload.requestKey);
  assert.equal(receipt.read({ id: randomUUID() }), null);
  const next = reopen();
  await next.onShow();
  assert.ok(next.data.pending);
  await next.onSubmit();
  assert.equal(writes, 1);
  const id = randomUUID();
  shop.reconcileContact = async requestKey => {
    assert.equal(requestKey, payload.requestKey);
    return { state: "committed", id, kind: "consult" };
  };
  await next.onCheck();
  assert.equal(receipt.read(user), null);
  assert.equal(next.data.result.id, id);
  assert.deepEqual(links, [{ url: ROUTES.MY_REQUEST_DETAIL, data: { id } }]);
  auth.saveSession({ token: randomUUID(), user: { id: randomUUID(), role: "customer" } });
  assert.equal(next.data.result, null);
  assert.equal(next.data.form.phone, "");
  assert.equal(next.data.unit, null);
});

test("预约日期失效不重填手机号，变价后先确认，未提交的核对编号不再复用", async t => {
  const { page, user, modals } = device(t, "shop/consult/index", { unitId, mode: "appointment" });
  await page.onShow();
  page.onDate(tap({ date: options.minDate }));
  page.onSlot(tap({ index: 0 }));
  page.onInput(input("phone", phone));
  page.onInput(input("name", "顾客"));
  const newer = { ...stock, contactVersion: version(), price: 1750 };
  shop.contactOptions = async () => ({ ...options, minDate: "2026-12-30" });
  shop.unit = async () => newer;
  await page.load(true);
  assert.equal(page.data.form.date, "");
  assert.equal(page.data.form.phone, phone);
  assert.equal(page.data.changed, true);
  await page.onSubmit();
  assert.ok(page.data.alerts.date);
  page.onDate(input("date", options.maxDate));
  const writes = [];
  shop.appointment = async data => {
    writes.push(data);
    if (writes.length === 1) throw Error("超时");
    return { id: randomUUID(), kind: "appointment", ...data, createdAt: "2026-12-10T04:30:00.000Z" };
  };
  const first = page.onSubmit();
  assert.match(modals[0].content, /1,750/);
  modals[0].success({ confirm: true });
  await first;
  assert.ok(receipt.read(user));
  shop.reconcileContact = async () => ({ state: "unknown" });
  await page.onCheck();
  assert.ok(receipt.read(user));
  shop.reconcileContact = async () => ({ state: "closed" });
  await page.onCheck();
  assert.equal(page.data.pending, null);
  assert.equal(page.data.form.name, "顾客");
  assert.equal(writes.length, 1);
  const fresh = page.onSubmit();
  modals[1].success({ confirm: true });
  await fresh;
  assert.notEqual(writes[0].requestKey, writes[1].requestKey);
  assert.equal(writes[1].timeSlot, options.timeSlots[0]);
  assert.equal(writes[1].contactVersion, newer.contactVersion);
  assert.equal(page.data.result.time, "2026-12-10 12:30");
  assert.equal(page.data.form.phone, "");
  assert.equal(receipt.read(user), null);
});

test("代理下单固定分享来源，取消确认、存储不足、身份变化均不发请求，成功后展示保留截止时间", async t => {
  const { page, store, modals, reopen } = device(t, "shop/consult/index", { unitId, mode: "order" });
  const source = randomBytes(12).toString("base64url");
  store.set("ch", { shareId: source });
  shop.unit = async () => ({ ...stock, priceType: "agent" });
  const order = reopen();
  assert.notEqual(order, page);
  await order.onShow();
  order.onInput(input("phone", phone));
  order.onInput(input("name", "顾客"));
  let writes = 0;
  shop.order = async (data, channel) => {
    writes++;
    assert.equal(channel, source);
    assert.equal(data.price, undefined);
    return { id: randomUUID(), kind: "order", agentOrder: { sharePrice: stock.price, status: "locked", lockExpiresAt: "2026-12-25T16:11:00Z" } };
  };
  const cancel = order.onSubmit();
  assert.match(modals[0].content, /25 分钟/);
  modals[0].success({ confirm: false });
  await cancel;
  const save = wx.setStorageSync;
  wx.setStorageSync = () => { throw Error("已满"); };
  const noSpace = order.onSubmit();
  modals[1].success({ confirm: true });
  await noSpace;
  assert.equal(writes, 0);
  assert.match(order.data.error, /存储空间/);
  wx.setStorageSync = save;
  store.set("ch", { shareId: randomBytes(12).toString("base64url") });
  const submit = order.onSubmit();
  modals[2].success({ confirm: true });
  await submit;
  assert.equal(writes, 1);
  assert.equal(order.data.result.deadline, "2026-12-26 00:11");
});

test("切换账号时未结束的确认不能代新用户下单，预约时段不可用不影响普通咨询", async t => {
  const { page, modals } = device(t, "shop/consult/index", { unitId, mode: "order" });
  shop.unit = async () => ({ ...stock, priceType: "agent" });
  shop.contactOptions = async () => { throw Error("预约时段配置无效"); };
  let submitted = false;
  shop.order = async () => { submitted = true; };
  await page.onShow();
  assert.equal(page.data.options, null);
  assert.equal(page.data.problem, "");
  page.onInput(input("phone", phone));
  page.onInput(input("name", "顾客"));
  const submit = page.onSubmit();
  auth.saveSession({ token: randomUUID(), user: { id: randomUUID(), role: "customer" } });
  modals[0].success({ confirm: true });
  await submit;
  assert.equal(page.data.form.name, "");
  assert.equal(submitted, false);
});

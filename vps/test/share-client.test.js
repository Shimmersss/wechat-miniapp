const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomBytes, randomUUID } = require("node:crypto");
const config = { brand: { name: "数码门店" }, storageKeys: { channel: "ch", user: "user", token: "token" } };
const share = {};
require.cache[require.resolve("../../miniprogram/config/index")] = { loaded: true, exports: config };
require.cache[require.resolve("../../miniprogram/api/index")] = { loaded: true, exports: { share } };
const channel = require("../../miniprogram/utils/channel");
const track = require("../../miniprogram/utils/track");
const sharing = require("../../miniprogram/utils/share");
const { ROUTES } = require("../../miniprogram/utils/router");
const auth = require("../../miniprogram/utils/auth");
const choice = require("../../miniprogram/packages/staff/share/choice");
const id = () => randomBytes(12).toString("base64url");
const tap = dataset => ({ currentTarget: { dataset } });
const device = index => ({ id: randomUUID(), name: "设备" + index, price: 1000 + index, priceVersion: 1, priceType: "retail" });

function setup(t, name, query = {}, role = "sales") {
  const store = new Map(), modals = [], links = [];
  let page;
  const app = { globalData: { privacy: false } };
  global.wx = {
    getStorageSync: key => store.get(key), setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: key => store.delete(key), showModal: modal => modals.push(modal),
    pageScrollTo() {}, stopPullDownRefresh() {}, showToast() {}, getWindowInfo: () => ({ windowWidth: 375, windowHeight: 752 })
  };
  global.getApp = () => app;
  global.Page = spec => {
    page = { ...spec, route: "packages/" + name + "/index", $go: (url, data) => links.push({ url, data }),
      setData(patch) { Object.assign(this.data, patch); } };
  };
  const user = { id: randomUUID(), role, ...(role === "sales" ? { staffNo: randomUUID(), visibleFields: ["wholesalePrice"] } : {}) };
  auth.saveSession({ token: randomUUID(), user });
  if (name) {
    const file = require.resolve("../../miniprogram/packages/" + name + "/index");
    delete require.cache[file];
    require(file);
    page.onLoad(query);
  }
  t.after(() => {
    page?.onUnload();
    channel.clear();
    for (const key of Object.keys(share)) delete share[key];
    for (const k of ["wx", "Page", "getApp"]) delete global[k];
  });
  return { page, store, user, modals, links };
}

test("无效、冲突和重复编号不复用旧渠道，预览没有持久化或访问统计，退出恢复来源", t => {
  const { store } = setup(t);
  const first = id(), second = id(), third = id();
  channel.captureFromLaunch({ query: { s: first } });
  assert.equal(channel.open({}, { s: "wrong/path" }), null);
  assert.equal(channel.open({}, { s: first, scene: "s=" + second }), null);
  assert.equal(channel.open({}, { scene: "s=" + first + "&s=" + second }), null);
  channel.captureFromLaunch({ path: ROUTES.POSTER, query: { s: second } });
  assert.equal(channel.getHeaderValue(), first);
  const page = {}, inner = {};
  assert.equal(channel.open(page, { s: second, preview: "1" }), second);
  assert.equal(channel.open(inner, { s: second }), second);
  assert.equal(store.get("ch").shareId, first);
  track.pageView("packages/shop/collection/index");
  assert.ok(![...store.keys()].some(key => key.includes("outbox")));
  channel.close(inner);
  assert.equal(channel.getHeaderValue(), second);
  channel.close(page);
  assert.equal(channel.getHeaderValue(), first);
  channel.open(page, { s: second, preview: "1" });
  wx.setStorageSync = () => { throw Error("full"); };
  channel.captureFromLaunch({ path: ROUTES.PRODUCT, query: { scene: encodeURIComponent("s=" + third) } });
  channel.close(page);
  assert.equal(channel.getHeaderValue(), third);
});

test("同行卡片使用本地封面且只含分享编号，指定单机仍转发原合集，断网不改成另一个价格渠道", async t => {
  setup(t);
  const link = { shareId: id(), units: [device(1)], unitCount: 2, channel: "peer", imageUrl: "hidden", title: "价格" };
  share.resolve = async () => { throw Error("offline"); };
  const message = sharing.message(link);
  for (const card of [message, await message.promise]) {
    assert.equal(card.path, ROUTES.COLLECTION + "?s=" + link.shareId);
    assert.equal(card.imageUrl, "/assets/images/share-cover.png");
    assert.doesNotMatch(card.title, /价格/);
  }
  const rows = Array.from({ length: 65 }, (_, n) => device(n));
  assert.deepEqual(choice.addPage(rows.slice(0, 4), rows), rows.slice(0, 50));
});

test("切换渠道时清空旧价，核对中发起的新搜索不会被旧结果覆盖，不可用项阻止生成", async t => {
  const { page, links } = setup(t, "staff/share");
  const rows = [device(1), device(2), device(3)];
  const peer = { ...rows[1], price: 815, priceType: "wholesale" };
  let late;
  share.candidates = async q => ({ list: rows, total: 3 });
  await page.onShow();
  page.onToggle(tap({ index: 0 }));
  page.onToggle(tap({ index: 1 }));
  assert.equal(page.data.available, 1);
  share.candidates = () => new Promise(resolve => { late = resolve; });
  const slow = page.onReview();
  share.candidates = async q => {
    assert.equal(q.channel, "peer");
    assert.equal(q.ids, rows.slice(0, 2).map(u => u.id).join(","));
    assert.equal(page.data.chosen[0].price, undefined);
    return { list: [peer] };
  };
  await page.onChannel(tap({ channel: "peer" }));
  late({ list: rows });
  await slow;
  assert.equal(page.data.unavailable, 1);
  assert.equal(page.data.chosen[0].price, undefined);
  assert.equal(page.data.chosen[1].price, 815);
  await page.onCreate();
  assert.equal(links.length, 0);
  page.onRemoveUnavailable();
  assert.equal(page.data.chosen.length, 1);
});

test("主推设备顺序随版本提交，生成中不能双击重发，返回后核对撤销状态", async t => {
  const { page, links } = setup(t, "staff/share");
  const rows = [device(1), device(2), device(3)];
  share.candidates = async () => ({ list: rows, total: 3 });
  await page.onShow();
  page.onAddVisible();
  share.candidates = async () => ({ list: [{ ...rows[0], price: 1100, priceVersion: 2 }, ...rows.slice(1)] });
  await page.onReview();
  assert.equal(page.data.chosen[0].changed, true);
  page.onFirst(tap({ id: rows[1].id }));
  let submitted = 0;
  const shareId = id();
  share.createLink = async data => {
    submitted++;
    assert.deepEqual(data, { channel: "customer", unitIds: [rows[1].id, rows[0].id, rows[2].id], versions: [1, 2, 1] });
    return { shareId };
  };
  await Promise.all([page.onCreate(), page.onCreate()]);
  assert.equal(submitted, 1);
  assert.deepEqual(links, [{ url: ROUTES.POSTER, data: { s: shareId } }]);
  page.onHide();
  share.resolve = async () => { throw Object.assign(Error(), { code: 404 }); };
  await page.onShow();
  assert.equal(page.data.savedId, "");
});

test("我的分享在换人或撤销确认过期后丢弃旧操作，先点取消不修改状态", async t => {
  const { page, modals } = setup(t, "shop/shares");
  const record = { id: id(), state: "active", channel: "customer", canRevoke: true, names: ["本人的分享"], count: 1 };
  let calls = 0, late;
  share.history = async () => ({ list: [record], total: 1 });
  share.revoke = async () => { calls++; };
  await page.onShow();
  const event = tap({ id: record.id });
  const cancel = page.onRevoke(event);
  modals[0].success({ confirm: false });
  await cancel;
  assert.equal(calls, 0);
  const operation = page.onRevoke(event);
  share.history = () => new Promise(resolve => { late = resolve; });
  const task = page.load(true, true);
  share.history = async () => ({ list: [], total: 0 });
  auth.saveSession({ token: randomUUID(), user: { role: "customer", id: randomUUID() } });
  assert.deepEqual(page.data.list, []);
  modals[1].success({ confirm: true });
  late({ list: [record], total: 1 });
  await Promise.all([task, operation]);
  assert.equal(calls, 0);
  assert.equal(page.data.list.length, 0);
});

test("合集按实际分享价排序，撤销后重新核验不再呈现设备或转发原编号", async t => {
  const s = id();
  const { page, links } = setup(t, "shop/collection", { s }, "customer");
  const units = [device(2), device(3), device(1)];
  share.resolve = async () => ({ shareId: s, units, channel: "customer" });
  await page.onShow();
  page.onSort(tap({ sort: "1" }));
  assert.deepEqual(page.data.list.map(u => u.price), [1001, 1002, 1003]);
  page.onSelect({ detail: { id: units[0].id } });
  assert.deepEqual(links[0], { url: ROUTES.PRODUCT, data: { id: units[0].id, s } });
  page.onKeyword({ detail: { value: "设备3" } });
  assert.equal(page.data.list.length, 1);
  share.resolve = async () => { throw Object.assign(Error("已撤销"), { code: 404 }); };
  await page.load();
  assert.deepEqual(page.data.list, []);
  assert.equal(page.onShareAppMessage().path, ROUTES.SHOP);
});

function posterReply(s, channel = "customer") {
  return { shareId: s, channel, units: [device(1)], stamp: id(), owned: true,
    qrcodeStatus: "unconfigured", posterAvailable: false, qrcode: null };
}

test("无微信凭据只能选择商品图，扫码渲染单独拒绝，预览保留分享人原来的商城", async t => {
  const s = id(), source = id();
  const { page, store, links } = setup(t, "shop/poster", { s });
  store.set("ch", { shareId: source });
  const result = posterReply(s);
  share.poster = async () => result;
  await page.onShow();
  assert.equal(page.data.withCode, false);
  assert.equal(page.data.codePossible, false);
  page.onFormat(tap({ format: "code" }));
  assert.equal(page.data.withCode, false);
  assert.equal(page.data.posterPath, "");
  const { draw } = require("../../miniprogram/packages/shop/poster/draw");
  await assert.rejects(draw(page, result, "teal", true, new Map()), /暂无法生成/);
  page.onPreview();
  assert.deepEqual(links, [{ url: ROUTES.PRODUCT, data: { s, preview: "1" } }]);
  assert.equal(channel.getHeaderValue(), source);
  assert.equal(JSON.stringify(page.data).includes("base64"), false);
});

test("撤销或价格版本变动后不能把旧海报写入相册；切换账号立即清除分享资料", async t => {
  const s = id();
  const { page } = setup(t, "shop/poster", { s });
  let saved = 0, replies = 0;
  const result = posterReply(s);
  share.poster = async () => { replies++; return result; };
  wx.saveImageToPhotosAlbum = () => { saved++; };
  await page.onShow();
  page.setData({ posterPath: "previous.png" });
  share.resolve = async () => ({ ...result, stamp: id() });
  await page.onSave();
  assert.equal(replies, 2);
  assert.equal(saved, 0);
  assert.equal(page.data.posterPath, "");
  page.setData({ posterPath: "previous.png" });
  share.resolve = async () => { throw Object.assign(Error("已撤销"), { code: 404 }); };
  await page.onSave();
  assert.equal(saved, 0);
  assert.equal(page.data.stopped, true);
  assert.equal(page.data.posterPath, "");
  assert.equal(page.data.info, null);
  assert.equal(page._record, null);
  auth.saveSession({ token: randomUUID(), user: { id: randomUUID(), role: "customer" } });
  assert.match(page.data.error, /账号已更新/);
});

test("同行文案需要明确同意，离开页面和更换身份不能将迟到的批发价放到剪贴板", async t => {
  const s = id();
  const { page, modals } = setup(t, "shop/poster", { s });
  let written = 0, finish;
  share.poster = async () => posterReply(s, "peer");
  share.copywriting = () => new Promise(resolve => { finish = resolve; });
  wx.setClipboardData = () => { written++; };
  await page.onShow();
  const a = page.onCopy();
  const b = page.onCopy();
  assert.equal(modals.length, 1);
  assert.match(modals[0].content, /批发价/);
  modals[0].success({ confirm: false });
  await Promise.all([a, b]);
  assert.equal(finish, undefined);
  const c = page.onCopy();
  modals[1].success({ confirm: true });
  await Promise.resolve();
  page.onHide();
  finish({ shareId: s, text: "同行报价" });
  await c;
  assert.equal(written, 0);
});

test("小程序码服务不可用时重新核对商品图；无照片也能展示说明，电池 0 不被忽略", async t => {
  const s = id();
  const { page } = setup(t, "shop/poster", { s });
  const kinds = [];
  share.poster = async (sid, format) => {
    kinds.push(format);
    if (format === "code") throw Object.assign(Error(), { code: 503 });
    return { ...posterReply(sid), qrcodeStatus: "omitted", posterAvailable: true };
  };
  await page.onShow();
  assert.deepEqual(kinds, ["code", "photo"]);
  assert.equal(page.data.withCode, false);
  assert.equal(page.data.codePossible, true);
  assert.match(page.data.issue, /普通商品图/);
  const { specs } = require("../../miniprogram/packages/shop/poster/art");
  assert.equal(specs({ battery: 0, color: "白色" }, true), "白色 · 电池 0%");
});

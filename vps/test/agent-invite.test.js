const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");

const agent = {};
const brand = { name: "数码门店" };
const channelId = () => randomBytes(12).toString("base64url");
const config = { brand, storageKeys: { channel: "ch", user: "u", token: "t" } };
require.cache[require.resolve("../../miniprogram/config/index")] = { loaded: true, exports: config };
require.cache[require.resolve("../../miniprogram/api/index")] = { loaded: true, exports: { agent } };
require.cache[require.resolve("../../miniprogram/utils/track")] = { loaded: true, exports: { pageView() {} } };
const auth = require("../../miniprogram/utils/auth");
const { ROUTES } = require("../../miniprogram/utils/router");
const channel = require("../../miniprogram/utils/channel");
const shareId = channelId(), inviteCode = "ABC123AB";
const rejected = {
  status: "rejected", name: "申请人", phone: "19900001234", region: "上海市 上海市 黄浦区",
  inviterCode: inviteCode, reviewRemark: "请核对地区"
};

function device(t, name = "apply", query = {}) {
  const store = new Map();
  const app = { globalData: {} };
  const user = { id: randomUUID(), role: name === "apply" ? "customer" : "agent", agentStatus: "active" };
  let page;
  global.wx = {
    getStorageSync: key => store.get(key),
    setStorageSync: (key, value) => store.set(key, value),
    removeStorageSync: key => store.delete(key),
    pageScrollTo() {}
  };
  global.getApp = () => app;
  global.Page = opt => {
    page = { ...opt, setData(update, cb) {
      for (const [field, value] of Object.entries(update)) {
        const [key, inner] = field.split(".");
        if (inner) this.data[key][inner] = value;
        else this.data[key] = value;
      }
      if (cb) cb();
    } };
  };
  auth.saveSession({ token: randomUUID(), user });
  const path = require.resolve("../../miniprogram/packages/agent/" + name + "/index");
  delete require.cache[path];
  require(path);
  page.onLoad(query);
  t.after(() => {
    page.onUnload();
    for (const name of ["wx", "getApp", "Page"]) delete global[name];
    for (const key of Object.keys(agent)) delete agent[key];
  });
  return page;
}

test("邀请卡只带 s，直接进入和扫码不会覆盖原商品渠道，未配海报不创建图片", async t => {
  const page = device(t, "invite");
  agent.invite = async () => ({ list: [], total: 0, active: 0, shareId, inviteCode, posterAvailable: false });
  await page.onShow();
  assert.equal(page.onShareAppMessage().path, ROUTES.AGENT_APPLY + "?s=" + shareId);
  const product = channelId();
  channel.captureFromLaunch({ path: ROUTES.PRODUCT, query: { s: product } });
  channel.captureFromLaunch({ path: ROUTES.AGENT_APPLY.slice(1), query: { s: shareId } });
  channel.captureFromLaunch({ path: ROUTES.AGENT_APPLY, query: { scene: encodeURIComponent("s=" + shareId) } });
  assert.equal(channel.getHeaderValue(), product);
  await page.onSave();
  assert.equal(page.data.posterError, "");
  const { draw } = require("../../miniprogram/packages/agent/invite/draw");
  await assert.rejects(draw(page, { inviteCode, qrcodeStatus: "unconfigured", qrcode: null }, brand), /暂无法生成/);
});

test("扫码后邀请核对失败需显式处理，切换账号立即清空申请人资料", async t => {
  const page = device(t, "apply", { scene: encodeURIComponent("s=" + shareId) });
  agent.me = async () => rejected;
  agent.resolveInvite = id => { assert.equal(id, shareId); throw Error("邀请已失效"); };
  await page.onShow();
  assert.equal(page.data.inviteError, "邀请已失效");
  page.onAgree();
  await page.onSubmit();
  assert.equal(page.data.form.inviteCode, "");
  assert.equal(page.data.form.phone, rejected.phone);
  page.onRemoveCode();
  await page.load();
  assert.equal(page.data.inviteError, "");
  assert.equal(page.data.form.inviteCode, "");
  auth.saveSession({ token: randomUUID(), user: { role: "customer", id: randomUUID() } });
  assert.equal(page.data.form.name, "");
  assert.equal(page.data.form.phone, "");
  assert.deepEqual(page.data.details, []);
  assert.equal(page.canEdit(), false);
});

test("被退回申请保留邀请资料，重复点击和提交断网只核对结果，不重发", async t => {
  const page = device(t);
  let submits = 0;
  agent.me = async () => rejected;
  await page.onShow();
  assert.equal(page.data.form.inviteCode, inviteCode);
  assert.deepEqual(page.data.form.region, rejected.region.split(" "));
  await page.onSubmit();
  assert.ok(page.data.errors.agreed);
  page.onAgree();
  agent.apply = async data => {
    submits++;
    assert.equal(data.inviteCode, inviteCode);
    assert.equal(data.agreed, true);
    throw Error("未收到响应");
  };
  agent.me = async () => { throw Error("网络中断"); };
  await Promise.all([page.onSubmit(), page.onSubmit()]);
  assert.equal(submits, 1);
  assert.equal(page.canEdit(), false);
  assert.equal(page.data.form.name, rejected.name);
  agent.me = async () => ({ ...rejected, status: "pending" });
  await page.load();
  assert.equal(page.data.state.status, "pending");
  assert.equal(page.data.form.phone, "");
  assert.ok(!JSON.stringify(page.data.details).includes(rejected.phone));
  assert.equal(submits, 1);
});

test("迟到的代理申请和验证失败都不能解锁另一账号的提交入口", async t => {
  const page = device(t, "apply", { s: shareId });
  let finish;
  agent.me = async () => { throw Error("进度服务暂不可用"); };
  await page.onShow();
  assert.equal(page.canEdit(), false);
  agent.me = async () => rejected;
  agent.resolveInvite = async () => ({ inviteCode });
  await page.load();
  assert.ok(page.data.linked);
  page.onAgree();
  agent.apply = () => new Promise(r => { finish = r; });
  const request = page.onSubmit();
  auth.saveSession({ token: randomUUID(), user: { role: "customer", id: randomUUID() } });
  finish({ ...rejected, status: "pending" });
  await request;
  assert.equal(page.data.state, null);
  assert.equal(page.canEdit(), false);
  assert.equal(page.data.saving, false);
});

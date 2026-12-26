const { test } = require("node:test");
const assert = require("node:assert/strict");

const client = {};
require.cache[require.resolve("../../miniprogram/api/index")] = { loaded: true, exports: { agent: client } };
const { amountError, catalog, withSpecs } = require("../../miniprogram/packages/agent/catalog");
const unit = { id: "unit", name: "实拍设备", battery: 99, ram: "8G", storage: "256G", markupMax: 100, markup: 0, retail: 2800 };
const priced = value => ({ ...unit, markup: value, sharePrice: 2734.56, revision: "record-" + value });
function setup(t) {
  const page = { ...catalog(true), __authOk: true, __visible: true, setData(data) { Object.assign(this.data, data); }, $toast() {} };
  global.wx = { hideKeyboard() {} };
  page.onLoad();
  page.openEditor(unit);
  t.after(() => { page.onUnload(); delete global.wx; });
  return page;
}

test("加价限定到分，保留电池及内存，不在前端推算价格", () => {
  for (const value of ["-0", ".05", "1e1", "1.200", "100.01", ""]) assert.ok(amountError(value, 100));
  for (const value of ["0", "0.01", "2.1", "100.00"]) assert.equal(amountError(value, 100), "");
  assert.equal(withSpecs(unit).specs, "8G+256G · 电池 99%");
  assert.equal(withSpecs({ battery: "0%" }).specs, "电池 0%");
});

test("快速更改加价时只保留最后报价，取消确认不保存，重复点击只提交一次", async t => {
  const page = setup(t);
  let firstResolve, modal;
  const writes = [];
  client.quote = (id, data) => data.markup === "1" ? new Promise(r => { firstResolve = r; }) : priced(Number(data.markup));
  client.setMarkup = async (...args) => { writes.push(args); return priced(8); };
  client.units = async () => ({ list: [priced(8)], total: 1 });
  wx.showModal = options => { modal = options; };
  page.setDraft("1");
  const previous = page.previewPrice();
  page.setDraft("8");
  await page.previewPrice();
  firstResolve(priced(1));
  await previous;
  assert.deepEqual(page.data.quote, priced(8));
  const cancel = page.onSave();
  assert.match(modal.content, /2734.56/);
  modal.success({ confirm: false });
  await cancel;
  assert.equal(writes.length, 0);
  const pending = page.onSave();
  await page.onSave();
  modal.success({ confirm: true });
  await pending;
  assert.deepEqual(writes, [["unit", { markup: "8" }, "record-8", modal.title]]);
  assert.equal(page.data.editor, null);
});

test("保存无回执时复查列表并明确提醒，不重新发送", async t => {
  const page = setup(t);
  let reads = 0, writes = 0;
  wx.showModal = options => options.success({ confirm: true });
  client.quote = async () => priced(56);
  client.setMarkup = async () => { writes++; throw Object.assign(new Error("断网"), { code: -1 }); };
  client.units = async () => { reads++; return { list: [priced(56)], total: 1 }; };
  page.setDraft("56");
  await page.previewPrice();
  await page.onSave();
  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.match(page.data.notice, /未收到保存回执/);
  assert.equal(page.data.list[0].markup, 56);
  assert.equal(page.data.quote, null);
});

test("页面离开后丢弃迟到的报价和确认", async t => {
  const page = setup(t);
  let finish;
  client.quote = () => new Promise(r => { finish = r; });
  page.setDraft("9");
  const quote = page.previewPrice();
  page.onClose();
  finish(priced(9));
  await quote;
  assert.equal(page.data.quote, null);
  assert.equal(page.data.editor, null);
});

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { batchAction, selectionState, toggleBatch } = require("../../miniprogram/packages/staff/inventory/selection");

const rows = Array.from({ length: 112 }, (_, i) => ({
  id: "unit-" + i, status: i % 4 === 1 ? "sold" : "in_stock", imeiMasked: "01****1234", cost: 100,
  name: "设备 " + i, thumbUrl: "image", imei1: "never-in-selection"
}));
const ids = list => list.map(item => item.id);
function select(previous, visible, mode, limit, excluded = {}) {
  const batch = batchAction(visible, mode, excluded, selectionState(previous), limit);
  const next = toggleBatch(previous, batch);
  assert.equal(Math.abs(next.length - previous.length), batch.count);
  return next;
}

test("跨筛选全选、撤选保留原顺序和其他结果，不复制价格、图片地址或完整串码", () => {
  const initial = select([], rows.slice(0, 4), "sell", 100);
  assert.deepEqual(ids(initial), ["unit-0", "unit-2", "unit-3"]);
  const next = select(initial, rows.slice(2, 10), "sell", 100);
  assert.deepEqual(ids(next), ["unit-0", "unit-2", "unit-3", "unit-4", "unit-6", "unit-7", "unit-8"]);
  assert.deepEqual(ids(select(next, rows.slice(2, 10), "sell", 100)), ["unit-0"]);
  assert.deepEqual(ids(select(next, [], "sell", 100)), ids(next));
  assert.equal(next.some(row => "cost" in row || "thumbUrl" in row || "imei1" in row), false);
});

test("标签允许历史设备，置顶、收银、出借和代理跳过不可用项，绝不挤掉已勾选的设备", () => {
  const label = select([], rows, "label", 50);
  assert.equal(label.length, 50);
  assert.deepEqual(ids(label), ids(rows.slice(0, 50)));
  assert.equal(select(label, rows.slice(55), "label", 50).length, 50);
  assert.equal(select(label, rows, "label", 50).length, 0);
  for (const [mode, limit] of [["pin", 19], ["loan", 41], ["pos", 70], ["agent", 100]]) {
    const picked = select([], rows, mode, limit, { "unit-0": true, "unit-6": true });
    assert.deepEqual(ids(picked), ids(rows.filter((u, i) => u.status === "in_stock" && ![0, 6].includes(i)).slice(0, limit)));
    const state = selectionState(picked);
    assert.equal(state.selected[picked.at(-1).id], state.selectedCount);
    assert.equal(select(picked, rows, mode, limit, { "unit-0": true, "unit-6": true }).length, 0);
  }
});

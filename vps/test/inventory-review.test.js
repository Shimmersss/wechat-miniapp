const assert = require('node:assert/strict');
const { test } = require('node:test');
const { tap } = require('./page-driver');

// 仅驱动库存页的本地选机与核对，不读取本机配置，也不提供写入接口。
const inventory = {};
require.cache[require.resolve('../../miniprogram/config/index')] = { loaded: true, exports: { storageKeys: {} } };
require.cache[require.resolve('../../miniprogram/api/index')] = { loaded: true, exports: { inventory } };
let definition;
global.Page = page => { definition = page; };
require('../../miniprogram/packages/staff/inventory/list');
delete global.Page;

const units = Array.from({ length: 100 }, (_, i) => ({
  id: '00000000-0000-4000-8000-000000af' + String(i).padStart(4, '0'),
  name: '平板 Air', ram: '8G', storage: '256G', color: i % 2 ? '蓝色' : '银色',
  status: 'in_stock', identifierMode: 'serial', flags: { shareAgent: i % 2 === 0 },
  imei1: '未脱敏串码', serialNo: '完整序列号', cost: 4321, thumbUrl: '私有地址'
}));
const ids = rows => rows.map(row => row.id);
function open(mode = 'label') {
  const page = { ...definition, __authOk: true, revision: 0, data: structuredClone(definition.data),
    setData(patch) {
      // 与页面驱动一致，库存列表和已选行均使用小程序的增量数据路径。
      for (const [path, value] of Object.entries(patch)) {
        const fields = path.replace(/\[(\d+)\]/g, '.$1').split('.');
        let target = this.data;
        for (const key of fields.slice(0, -1)) target = target[key];
        target[fields.at(-1)] = structuredClone(value);
      }
    } };
  page.setData({ pickMode: mode, picking: true, pick: { limit: mode === 'label' ? 50 : 100 } });
  return page;
}

test('跨筛选核对同款无串码设备，用编号尾号和规格查找，只保留原清单的脱敏字段与顺序', async t => {
  const p = open();
  let calls = 0;
  inventory.cards = async () => {
    const start = 20 * calls++;
    return { list: units.slice(start, start + 20), total: 20 };
  };
  await p.load(true);
  p.onSelectAll();
  const first = p.data.list[0];
  assert.equal(first.tail, 'AF0000');
  p.setData({ keyword: '平板' });
  await p.load(true);
  p.onItemTap(tap({ index: 0, id: first.id })); // 换页前的旧点击不能误选或取消。
  assert.equal(p.data.selectedCount, 20);
  p.onSelectAll();
  p.onReview();
  p.onReviewInput(tap({}, 'ＡＦ００３１ 蓝色 air  ８ｇ'));
  assert.deepEqual(p.data.reviewMatches, { [units[31].id]: true });
  assert.equal(p.data.selected[units[31].id], 32);
  assert.equal(p.data.reviewFound, 1);
  assert.equal(p.data.keyword, '平板');
  assert.deepEqual(p.labelSelection(), ids(units.slice(0, 40)));
  assert.doesNotMatch(JSON.stringify(p.data.selectedRows), /未脱敏串码|完整序列号|私有地址|4321/);
  p.onReviewInput(tap({}, '完整序列号'));
  assert.equal(p.data.reviewFound, 0);
  p.onReviewInput(tap({}, '  '));
  assert.equal(p.data.reviewMatches, null);
  global.wx = { stopPullDownRefresh: t.mock.fn() };
  t.after(() => { delete global.wx; });
  await p.onPullDownRefresh();
  assert.equal(wx.stopPullDownRefresh.mock.callCount(), 1);
  assert.equal(calls, 2);
});

test('过滤中的移除只改命中行，防止误清整单，清空和逐项移除均能按原位撤销', () => {
  const p = open('sell');
  p.setData({ list: units, user: { id: '员工' } });
  p.updateSelection([]);
  p.onSelectAll();
  p.onReview();
  p.onReviewInput(tap({}, 'af0079'));
  p.onClearSelected();
  p.onRemoveSelected(tap({ id: units[80].id }));
  assert.equal(p.data.selectedCount, 100);
  p.onRemoveSelected(tap({ id: units[79].id }));
  p.onRemoveSelected(tap({ id: units[79].id }));
  assert.equal(p.data.selectedCount, 99);
  assert.equal(p.data.selected[units[80].id], 80);
  assert.equal(p.data.reviewFound, 0);
  assert.equal(p.data.removedTail, 'AF0079');
  p.onResetReview();
  assert.equal(p.data.removedTail, '');
  p.onRemoveSelected(tap({ id: units[5].id }));
  p.onClearSelected();
  assert.equal(p.data.panel, 'review');
  assert.equal(p.data.selectedCount, 0);
  p.onUndoSelected();
  assert.equal(p.data.selectedCount, 98);
  p.onUndoSelected();
  p.onUndoSelected();
  p.onUndoSelected();
  p.onClosePanel();
  assert.deepEqual(p.saleSelection('员工'), ids(units));
});

test('串码仅按可见字段匹配，关闭抽屉后不保留核对搜索和撤销栈', () => {
  const p = open();
  p.setData({ list: [{ ...units[0], serialMasked: 'AB****T31' }, { ...units[1], imeiMasked: '12****7438' }] });
  p.onItemTap(tap({ index: 0 }));
  p.onItemTap(tap({ index: 1 }));
  p.onReview();
  p.onReviewInput(tap({}, 't31'));
  assert.deepEqual(p.data.reviewMatches, { [units[0].id]: true });
  p.onReviewInput(tap({}, '7438'));
  p.onRemoveSelected(tap({ id: units[1].id }));
  assert.equal(p.data.removedTail, 'AF0001');
  p.onUndoSelected();
  assert.equal(p.data.removedTail, '');
  assert.equal(p.data.reviewFound, 1);
  p.onRemoveSelected(tap({ id: units[1].id }));
  p.onClosePanel();
  p.onReview();
  p.onUndoSelected();
  assert.equal(p.data.reviewQuery, '');
  assert.deepEqual(p.labelSelection(), [units[0].id]);
  p.onRemoveSelected(tap({ id: units[0].id }));
  assert.equal(p.data.selectedCount, 0);
  p.onUndoSelected();
  assert.deepEqual(p.labelSelection(), [units[0].id]);
});

test('出借单跳过上页已选项，核对抽屉中不回传，完成后只按整单勾选顺序回传编号', t => {
  const p = open('loan');
  const received = [];
  const events = require('../../miniprogram/utils/events');
  t.after(events.on('loan:units-selected', rows => received.push(rows)));
  p.$back = () => {};
  p.setData({ pickFor: 'loan', list: units, excluded: { [units[0].id]: true }, pick: { limit: 3 } });
  p.updateSelection([]);
  p.onSelectAll();
  p.onReview();
  p.onReviewInput(tap({}, 'af0002'));
  p.onConfirmPick();
  assert.equal(received.length, 0);
  p.onRemoveSelected(tap({ id: units[2].id }));
  p.onUndoSelected();
  p.onClosePanel();
  p.onConfirmPick();
  assert.deepEqual(received, [ids(units.slice(1, 4))]);
});

test('代理冲突重新核对后不恢复失效行，保留最新开关，待回执、提交中与失权时禁止变更', async () => {
  const p = open('agent');
  const list = units.slice(0, 4);
  p.setData({ list });
  p.updateSelection([]);
  p.onSelectAll();
  inventory.checkShareAgent = async () => ({ states: { [list[0].id]: false, [list[2].id]: true } });
  inventory.cards = async () => ({ list, total: list.length });
  await p.reconcileSharing(ids(list), { code: 409 });
  assert.equal(p.data.panel, 'review');
  assert.equal(p.data.reviewSize, 2);
  assert.match(p.data.reviewNote, /已移除 2 台.*1 台转发状态已变化/);
  p.onClearSelected();
  p.onUndoSelected();
  assert.deepEqual(ids(p.data.selectedRows), [list[0].id, list[2].id]);
  assert.equal(p.data.selectedRows[0].shareAgent, false);
  assert.equal(p.data.selectedRows[0].flagChanged, true);
  for (const key of ['receipt', 'receiptError', 'saving', 'receiptBusy']) {
    p.setData({ [key]: true });
    p.onClearSelected();
    assert.equal(p.data.selectedCount, 2);
    p.setData({ [key]: false });
  }
  p.__authOk = false;
  p.onClearSelected();
  assert.equal(p.data.selectedCount, 2);
});

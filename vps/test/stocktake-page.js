const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openPage, tap } = require('./page-driver');
const { encodeDeviceLabel } = require('../../miniprogram/utils/device-label-code');

const board = 'packages/staff/inventory/stocktake';
const run = board + '-run';
const report = board + '-result';
const ui = value => tap({}, value);

async function choose(driver, attempt, yes = true) {
  const result = attempt();
  await driver.idle();
  driver.confirm(yes);
  await result;
  await driver.idle();
}
function discard(driver, suffix) {
  const original = driver.wx.request;
  driver.wx.request = options => original(options.method === 'POST' && options.url.endsWith(suffix) ? {
    ...options, success: () => options.fail({ errMsg: 'request:fail timeout' })
  } : options);
}
function readId(driver, expected) {
  const url = driver.navigation.at(-1);
  assert.ok(url?.startsWith('/' + expected + '?id='), url || '未跳转到目标单据');
  return url.split('id=')[1];
}

module.exports = async function stocktakePage(t, ctx) {
  const { app, call, boss, warehouse, first, ids, fixture, open, read, items, scan, post, add } = ctx;
  const visit = (test, route, query, storage, user = warehouse) => openPage(test, {
    app, call, token: user.token, route, query, storage
  });

  await t.test('从型号进入开盘，拒绝旧预览，丢失回执退出后工作台保留核对入口，仅查询一次原操作', async test => {
    const d = await visit(test, board, { modelId: first.id, modelName: first.name });
    const p = d.page;
    assert.equal(p.data.panel, 'setup');
    assert.equal(p.data.modelName, first.name);
    assert.ok(p.data.preview.expectedCount > 0);
    await p.onPreset(tap({ value: 'ready' }));
    p.onNote(ui('中断开单测试'));
    const initial = p.data.preview.expectedCount;
    await add('PAGE-COUNT-START');
    await choose(d, () => p.onStart());
    assert.match(p.data.issue, /变化/);
    assert.equal(p.data.preview, null);
    await p.refreshPreview();
    assert.equal(p.data.preview.expectedCount, initial + 1);
    await choose(d, () => p.onStart(), false);
    discard(d, '/stocktake-sessions');
    await choose(d, () => p.onStart());
    assert.equal(p.data.pending.operation, 'sessions.create');
    assert.equal(p.data.panel, '');
    assert.ok(d.load('utils/dashboard-todos').withDrafts([], p.data.user).some(x => x.key === 'pendingStocktake'));
    const key = d.load('utils/stocktake-pending').keyFor(p.data.user);
    assert.doesNotMatch(JSON.stringify(d.storage.get(key)), /中断开单|modelId|scopeVersion|note/);
    p.onHide();
    const other = await visit(test, board, {}, d.storage, boss);
    assert.equal(other.page.data.pending, null);
    other.page.onHide();
    const reopened = await visit(test, board, {}, d.storage);
    const next = reopened.page;
    assert.equal(next.data.pending.requestKey, p.data.pending.requestKey);
    await next.onCheckOriginal();
    const id = readId(reopened, run);
    assert.equal(reopened.requests.filter(x => x.method === 'POST' && x.url.endsWith('/stocktake-sessions')).length, 0);
    assert.ok(!reopened.storage.has(key));
    assert.equal((await read({ sessionId: id })).summary.expectedCount, initial + 1);
  });

  await t.test('标签和批量编号、重复暂停、撤销、后台停查、他人补扫、结盘核对与差异并发', async test => {
    const s = await open();
    const d = await visit(test, run, { id: s.sessionId });
    const p = d.page;
    assert.equal(p.data.open, true, p.data.error);
    const scanned = [encodeDeviceLabel(ids[0]), 'S/N: TEST-BOARD-02', ids[0], ids[3]];
    d.wx.scanCode = options => options.success({ result: scanned.shift() });
    await p.onScanLoop();
    assert.equal(scanned.length, 1);
    assert.equal(p.data.last.result, 'duplicate');
    assert.equal(p.data.summary.scannedCount, 2);
    p.onManual();
    p.onInput(ui('SLATE1\nnot a tag'));
    await p.onSubmitCodes();
    assert.match(p.data.issue, /第 2 行/);
    p.onInput(ui('SN: TEST-BOARD-03\nSLATE1\nslate1'));
    await p.onSubmitCodes();
    assert.equal(p.data.panel, 'feedback', p.data.issue);
    assert.equal(p.data.summary.scannedCount, 3);
    assert.equal(p.data.summary.extraCount, 1);
    const scanId = p.data.feedback[0].scanId;
    await choose(d, () => p.onUndo(tap({ id: scanId })));
    assert.equal(p.data.summary.scannedCount, 2);
    assert.equal(p.data.summary.undoCount, 1);
    await p.onTab(tap({ key: 'extra' }));
    const firstExtra = p.data.list[0];
    assert.notEqual(firstExtra.code, 'SLATE1');
    await p.onOriginalCode(tap({ key: firstExtra.rowKey }));
    assert.equal(d.confirm(false).content, 'SLATE1');
    assert.equal(d.copied.length, 0);
    await p.onOriginalCode(tap({ key: firstExtra.rowKey }));
    d.confirm(true);
    assert.deepEqual(d.copied, ['SLATE1']);
    p.togglePrivacy();
    await p.onOriginalCode(tap({ key: firstExtra.rowKey }));
    assert.equal(d.modals.length, 0);
    p.togglePrivacy();
    await p.onTab(tap({ key: 'pending' }));
    p.onPageScroll({ scrollTop: 400 });
    await scan(s, [ids[2]]);
    await p.checkProgress();
    assert.equal(p.data.updated, true);
    assert.equal(p.data.summary.scannedCount, 2);
    await p.onLatest();
    assert.equal(p.data.summary.scannedCount, 3);
    p.onHide();
    const priorRequests = d.requests.length;
    await p.checkProgress();
    assert.equal(d.requests.length, priorRequests);
    await p.onShow();
    await p.onReview();
    assert.equal(p.data.review.scannedCount, 3);
    await scan(s, [ids[3]]);
    await choose(d, () => p.onFinish(tap({ value: 'close' })));
    assert.match(p.data.message, /已有变化/);
    assert.equal(p.data.open, true);
    await p.onReview();
    assert.equal(p.data.review.scannedCount, 4);
    discard(d, '/close');
    await choose(d, () => p.onFinish(tap({ value: 'close' })));
    assert.equal(p.data.pending.operation, 'sessions.close');
    await p.onCheckOriginal();
    const id = readId(d, report);
    p.onHide();
    const e = await visit(test, report, { id });
    const view = e.page;
    const missing = view.data.list.find(x => x.type === 'missing');
    const originalCount = view.data.summary.openCount;
    await view.onItem(tap({ key: missing.rowKey }));
    assert.equal(view.data.previous, 'new');
    const payload = {
      view: 'work', requestKey: randomUUID(), type: 'unit', target: missing.target,
      resolution: 'pending', previous: 'new', note: '另一员工到柜台核对'
    };
    await post('/stocktakes/' + id + '/resolutions', payload);
    view.onChoice(tap({ key: 'found' }));
    view.onNote(ui('在库房高架找回'));
    await choose(e, () => view.onResolve());
    assert.equal(view.data.changed, true, view.data.issue);
    assert.equal(view.data.history[0].note, payload.note);
    assert.equal(view.data.choice, '');
    assert.equal(view.data.note, '在库房高架找回');
    view.onChoice(tap({ key: 'found' }));
    discard(e, '/resolutions');
    await choose(e, () => view.onResolve());
    assert.equal(view.data.pending.operation, 'records.resolve');
    await view.onCheckOriginal();
    assert.equal(view.data.summary.openCount, originalCount - 1, view.data.pendingIssue);
    await view.onTab(tap({ key: 'done' }));
    await view.onItem(tap({ key: view.data.list[0].rowKey }));
    assert.equal(view.data.history.length, 2);
    assert.equal(view.data.history[0].note, '在库房高架找回');
    assert.equal((await items({ reportId: id }, { state: 'done' })).total, 1);
  });

  await t.test('本地存储不足不提交，丢失批量回执后跨页重新核对，不保留输入串码', async test => {
    const s = await open(fixture);
    const driver = await visit(test, run, { id: s.sessionId });
    const { page, requests, storage, wx } = driver;
    const command = () => requests.filter(x => x.url.endsWith('/scans'));
    const original = wx.setStorageSync;
    wx.setStorageSync = (key, value) => {
      if (key.startsWith('stocktake_pending')) throw Error('full');
      return original(key, value);
    };
    page.onManual();
    page.onInput(ui('SENSITIVE-A2\nTEST-BOARD-04'));
    await page.onSubmitCodes();
    assert.equal(command().length, 0);
    assert.match(page.data.issue, /存储空间/);
    wx.setStorageSync = original;
    discard(driver, '/scans');
    await page.onSubmitCodes();
    assert.equal(command()[0].status, 200);
    assert.doesNotMatch(JSON.stringify([...storage]), /SENSITIVE-A2|TEST-BOARD-04/);
    page.onHide();
    const d = await visit(test, run, { id: s.sessionId }, storage);
    assert.equal(d.page.data.pending.operation, 'sessions.scan');
    await d.page.onCheckOriginal();
    assert.equal(d.page.data.summary.scannedCount, 1);
    assert.equal(d.page.data.summary.extraCount, 1);
    assert.equal(d.page.data.panel, 'feedback');
    assert.equal(d.page.data.feedback.length, 2);
    assert.equal(d.requests.filter(x => x.url.endsWith('/scans')).length, 0);
  });
};

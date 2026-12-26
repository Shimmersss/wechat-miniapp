const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');

const field = (name, value) => tap({ field: name }, value);
const attribute = (page, key, value) => page.onAttribute({ detail: { key, value } });
const pick = value => tap({ value });
const route = 'packages/staff/acceptance/index';

async function authorize(driver, action, yes = true) {
  const choice = action();
  await driver.idle();
  const dialog = driver.confirm(yes);
  await choice;
  await driver.idle();
  return dialog;
}

function interrupt(driver, suffix) {
  const submit = driver.wx.request;
  driver.wx.request = options => submit(options.method === 'POST' && options.url.endsWith(suffix) ? {
    ...options, success: () => options.fail({ errMsg: 'request:fail timeout' })
  } : options);
  return () => driver.requests.filter(r => r.method === 'POST' && r.url.endsWith(suffix));
}

async function prices(page) {
  await page.onContinue();
  assert.equal(page.data.step, 2, page.data.editorIssue);
  attribute(page, 'grade', '99新');
  for (const [k, v] of Object.entries({ retail: '29.30', wholesale: '24.50', agentBase: '24.60', checksConfirmed: true }))
    page.onEditorInput(field(k, v));
}

async function importRows(page, ...codes) {
  await page.onPaste();
  page.onPasteInput(tap({}, codes.join('\n')));
  await page.onImport();
  assert.equal(page.data.pasteError, '');
}

module.exports = async function receivingPage(t, ctx) {
  const { app, call, boss, order, proof, again, owner, history, detail, submit, pass } = ctx;
  const open = (test, po, query = {}) => openPage(test, {
    app, call, token: boss.token, route, query: { poId: po.id, ...query }
  });

  await t.test('操作验收页暂存、恢复、检查、丢失回执，再从采购单登记争议并复验原机', async test => {
    const po = await order(2);
    const driver = await open(test, po);
    const { page, storage, load, wx, requests } = driver;
    const draft = load('utils/purchase-pending');
    const user = page.data.user;
    const key = draft.draftKey(user, po.id);
    let warning = false;
    wx.enableAlertBeforeUnload = () => { warning = true; };
    wx.disableAlertBeforeUnload = () => { warning = false; };
    assert.equal(page.data.error, '');
    await importRows(page, 'QA-FOLD-101', 'QA-FOLD-102');
    assert.equal(page.data.todo, 2);
    assert.ok(warning);
    page.onRemove(tap({ key: page.data.cards[0].key }));
    assert.equal(page.data.todo, 1);
    page.onUndo();
    assert.equal(page.data.todo, 2);
    page.onSharedChange({ detail: { key: 'receipt', value: [{ fileId: proof.fileId, url: 'private-link' }] } });
    await page.onNext();
    page.onResult(pick('pass'));
    await page.onContinue();
    assert.match(page.data.editorIssue, /凭证/);
    page.onUseReceipt();
    await prices(page);
    page.onToggleNotes();
    page.onEditorInput(field('internalNote', '验收员留存'));
    await page.onSaveEditor();
    assert.equal(page.data.passed, 1, page.data.editorIssue);
    await authorize(driver, () => page.onSaveDraft());
    assert.equal(warning, false);
    assert.equal(page.data.savedDraft.total, 2);
    assert.doesNotMatch(JSON.stringify(storage.get(key)), /private-link|url|thumbUrl/);
    assert.equal(draft.readDraft({ ...user, id: 'different' }, po.id), null);
    assert.equal(draft.readDraft({ ...user, visibleFields: [] }, po.id), null);
    page.updateRows([]);
    page.setData({ shared: { receipt: [] } });
    await page.onRestore();
    assert.equal(page.data.todo, 2, page.data.issue);
    assert.equal(page.rows[0].checksConfirmed, false);
    assert.equal(page.rows[0].result, '');
    assert.equal(page.rows[0].previousResult, 'pass');
    assert.ok(page.data.shared.receipt[0].url);
    await page.onNext();
    assert.ok(page.data.editor.attributes.receipt[0].url);
    assert.equal(page.data.showNotes, true);
    page.onResult(pick('pass'));
    assert.equal(warning, true);
    await page.onContinue();
    await page.onSaveEditor();
    assert.match(page.data.editorIssue, /逐项核对/);
    page.onEditorInput(field('checksConfirmed', true));
    await page.onSaveEditor();
    await page.onNext();
    page.onResult(pick('fail'));
    page.onUseReceipt();
    page.onIssueType(pick('功能异常'));
    await page.onSaveEditor();
    assert.equal(page.data.failed, 1, page.data.editorIssue);
    await page.onReview();
    assert.equal(page.data.stage, 'review', page.data.issue);
    page.onInput(field('declaredCount', '1'));
    await page.onSubmit();
    assert.match(page.data.issue, /数量/);
    page.onInput(field('declaredCount', '2'));
    const writes = interrupt(driver, '/acceptance');
    await authorize(driver, () => page.onSubmit(), false);
    assert.equal(writes().length, 0);
    await authorize(driver, () => page.onSubmit());
    assert.equal(writes()[0].status, 200);
    assert.equal(page.data.pending.kind, 'accept');
    assert.doesNotMatch(JSON.stringify(page.data.pending), /QA-FOLD|fileId|retail/);
    assert.ok(storage.has(key));
    await page.onSubmit();
    await page.onCheck();
    assert.equal(page.data.result?.accepted, 1, page.data.issue);
    assert.equal(page.data.result.rejected, 1);
    assert.equal(page.data.pending, null);
    assert.equal(storage.has(key), false);
    assert.equal(writes().length, 1);
    assert.equal(requests.filter(r => r.url.endsWith('/form')).length, 1);
    const records = await history(po);
    assert.equal(records.total, 2);
    const issue = records.list[1];
    const detailPage = await openPage(test, {
      app, call, token: boss.token, route: 'packages/staff/purchase/detail', query: { id: po.id, tab: 'journal' }
    });
    const journal = detailPage.page;
    assert.equal(journal.data.history.length, 2, journal.data.historyError);
    await journal.onFilter(tap({ key: 'todo' }));
    assert.equal(journal.data.history.length, 1);
    await journal.onRecord(tap({ id: issue.id }));
    assert.equal(journal.data.evidence.initial[0].fileId, proof.fileId);
    journal.onDecision(pick('dispute'));
    journal.onNote(tap({}, '已联系换件'));
    await authorize(detailPage, () => journal.onResolve());
    assert.equal(journal.data.history[0].resolution, 'dispute', journal.data.issue);
    await journal.onRecord(tap({ id: issue.id }));
    journal.onReinspect();
    assert.ok(detailPage.navigation.at(-1).includes(issue.id));
    const retry = await open(test, po, { exceptionId: issue.id });
    const recheck = retry.page;
    assert.equal(recheck.data.exception.reason, '功能异常');
    assert.equal(recheck.data.exception.dispute, '已联系换件');
    const before = recheck.data.editor.serialNo;
    recheck.onCode(field('serialNo', 'WRONG-716'));
    assert.equal(recheck.data.editor.serialNo, before);
    attribute(recheck, 'receipt', [{ fileId: again.fileId }]);
    await prices(recheck);
    await recheck.onReinspect();
    assert.match(recheck.data.editorIssue, /复验/);
    recheck.onInput(field('reviewReason', '已更换支撑件，开合复测正常'));
    const resolves = interrupt(retry, '/resolve');
    await authorize(retry, () => recheck.onReinspect());
    assert.equal(resolves()[0].status, 200);
    await recheck.onCheck();
    assert.equal(recheck.data.result?.accepted, 1, recheck.data.issue);
    assert.equal(resolves().length, 1);
    assert.equal((await detail(po.id)).status, 'completed');
    const { rows } = await owner.query("SELECT serial_no FROM units WHERE serial_no LIKE 'QA-FOLD-%' ORDER BY serial_no");
    assert.deepEqual(rows.map(r => r.serial_no), ['QA-FOLD-101', 'QA-FOLD-102']);
    await journal.reload();
    assert.equal(journal.data.historyTotal, 0);
    await journal.onFilter(tap({ key: 'issues' }));
    await journal.onRecord(tap({ id: issue.id }));
    const proofRecord = journal.data.evidence;
    assert.equal(proofRecord.initial[0].fileId, proof.fileId);
    assert.equal(proofRecord.inbound[0].fileId, again.fileId);
    assert.equal(proofRecord.history.length, 2);
  });

  await t.test('验收页批中重复的两端都须处理，其他人先收货时提示刷新并保留待核对串码', async test => {
    const po = await order(3);
    const d = await open(test, po);
    const { page } = d;
    await importRows(page, 'PO-DUP-13', 'PO-DUP-13');
    assert.equal(page.data.cards.filter(c => /重复/.test(c.message)).length, 2);
    page.onRemove(tap({ key: page.data.cards[1].key }));
    await page.onNext();
    page.onResult(pick('pass'));
    attribute(page, 'receipt', [{ fileId: proof.fileId }]);
    await prices(page);
    await page.onSaveEditor();
    await submit(po, [pass(po, 'PO-DUP-14')]);
    await page.onReview();
    assert.equal(page.data.stale, true);
    assert.equal(page.data.stage, 'queue');
    await authorize(d, () => page.onReload());
    assert.equal(page.data.stale, false);
    assert.equal(page.data.todo, 1);
    assert.equal(page.data.form.remaining, 2);
    assert.equal(page.rows[0].serialNo, 'PO-DUP-13');
    assert.equal(page.rows[0].checksConfirmed, false);
    assert.equal((await history(po)).total, 1);
  });
};

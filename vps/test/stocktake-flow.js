const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

module.exports = async function stocktakeFlow(t, context) {
  const { app, call, owner, boss, warehouse, sales, customer } = context;
  const post = (url, body, role = boss, status) => call('POST', url, body, role.token, status);
  const get = (url, query = {}, role = boss, status) => call('GET', url, query, role.token, status);
  const rawPost = (url, payload, role = boss) => app.inject({
    method: 'POST', url: '/api/v1' + url, headers: { Authorization: 'Bearer ' + role.token }, payload
  });
  const sessions = '/stocktake-sessions';
  const records = '/stocktakes';
  const url = (s, suffix) => sessions + '/' + s.sessionId + '/' + suffix;
  const resultUrl = (s, suffix) => records + '/' + s.reportId + '/' + suffix;
  const data = fields => ({ view: 'work', requestKey: randomUUID(), ...fields });
  const read = (s, q = {}, ...rest) => get(url(s, 'units'), { view: 'work', ...q }, ...rest);
  const items = (s, q, ...rest) => get(resultUrl(s, 'items'), q, ...rest);
  const preview = scope => post(sessions + '/preview', scope);
  const board = (q, ...rest) => get(records, { view: 'work', ...q }, ...rest);
  const review = s => get(url(s, 'review'));
  const check = (operation, requestKey, ...rest) => post(sessions + '/reconcile', { operation, requestKey }, ...rest);
  const scan = (s, codes, ...rest) => post(url(s, 'scans'), data({ codes }), ...rest);
  const reverse = (s, scanId, ...rest) => post(url(s, 'undo'), data({ scanId, reason: '选错实物' }), ...rest);
  const supplier = await post('/suppliers', { name: '盘点零件供应方' });
  const makeModel = name => post('/models', { category: 'accessory', name, brandLabel: '盘点器材', series: '可折叠' });
  const first = await makeModel('盘点键盘'), second = await makeModel('盘点鼠标');
  const fixture = { modelId: first.id, statuses: ['in_stock'], note: '配件柜中层' };
  const open = async (scope = fixture, role = boss) => {
    const { scopeVersion } = await preview(scope);
    return post(sessions, data({ ...scope, scopeVersion }), role);
  };
  const add = async (serialNo, modelId = first.id) => {
    const form = await get('/models/' + modelId + '/form');
    const item = await post('/inbound/units', {
      requestKey: randomUUID(), serialNo, modelId, supplierId: supplier.id, templateVersion: form.version,
      attributes: { color: '黑色', grade: '99新' }, cost: '2307.89', retail: '2490', wholesale: '2390',
      agentBase: '2399', inspectionConfirmed: true, internalNote: '内部验收说明',
      flags: { showInShop: false, shareAgent: false, sharePeer: false }
    });
    return item.id;
  };
  const ids = [];
  for (let i = 1; i <= 5; i++) ids.push(await add('TEST-BOARD-0' + i));
  const meter = async () => (await owner.query(
    'SELECT count(*)::int n FROM inventory_ledger WHERE unit_id=ANY($1::uuid[])', [ids])).rows[0].n;

  await t.test('盘点范围预览、版本约束、进度筛选、员工隔离及核对封号', async () => {
    const summary = await preview(fixture);
    assert.equal(summary.expectedCount, 5);
    assert.equal(summary.counts.in_stock, 5);
    assert.equal(summary.modelName, '盘点键盘');
    await post(sessions + '/preview', { ...fixture, statuses: ['sold'] }, boss, 400);
    await post(sessions + '/preview', { ...fixture, category: 'accessory' }, boss, 400);
    await post(sessions + '/preview', fixture, sales, 403);
    await board({}, customer, 403);
    const body = data({ ...fixture, scopeVersion: summary.scopeVersion });
    ids.push(await add('TEST-BOARD-06'));
    await post(sessions, body, boss, 409);
    assert.equal((await board({ keyword: fixture.note })).total, 0);
    body.scopeVersion = (await preview(fixture)).scopeVersion;
    const [a, b] = await Promise.all([post(sessions, body), post(sessions, body)]);
    assert.equal(a.sessionId, b.sessionId);
    assert.equal(a.expectedCount, 6);
    assert.equal((await check('sessions.create', body.requestKey)).sessionId, a.sessionId);
    assert.equal((await check('sessions.create', body.requestKey, warehouse)).state, 'closed');
    await post(sessions, { ...body, note: '另一处货架' }, boss, 409);
    const key = randomUUID();
    assert.equal((await check('sessions.create', key)).state, 'closed');
    await post(sessions, { ...body, requestKey: key }, boss, 409);
    const page = await board({ keyword: '盘点键盘', mine: 1 });
    assert.equal(page.counts.open, 1);
    assert.equal(page.list[0].id, a.sessionId);
    assert.equal((await board({ keyword: '盘点键盘', mine: 1 }, warehouse)).total, 0);
    assert.equal((await board({ keyword: '盘点键盘' }, warehouse)).total, 1);
    assert.equal((await read(a, { pageSize: 3, page: 2 })).list.length, 3);
    assert.equal((await read(a, { keyword: 'TEST-BOARD-05' })).total, 1);
    await read(a, { pageSize: 101 }, boss, 400);
    await read(a, { state: 'todo' }, boss, 400);
    await read(a, {}, sales, 403);
    const revision = (await read(a)).summary.revision;
    await scan(a, [ids[1]]);
    await post(url(a, 'cancel'), data({ reason: '不再盘点', revision }), boss, 409);
    await post(url(a, 'cancel'), data({ reason: '柜号错误', revision: revision + 1 }));
    await scan(a, [ids[2]], boss, 409);
    assert.equal((await board({ bucket: 'cancelled', keyword: fixture.note })).list[0].status, 'cancelled');
    assert.equal((await read(a, { state: 'scanned' })).list[0].canUndo, false);
  });

  await t.test('多人扫同一台只算一次，误扫撤销只作用于当次，批量遇到重号全部回滚', async () => {
    const s = await open();
    const initial = await read(s);
    const [a, b] = await Promise.all([scan(s, [ids[0]]), scan(s, ['test-board-01'], warehouse)]);
    assert.deepEqual([a.list[0].result, b.list[0].result].sort(), ['duplicate', 'matched']);
    assert.equal(a.list[0].scanId, b.list[0].scanId);
    await read(s, { page: 2, version: initial.summary.version }, boss, 409);
    const saved = data({ codes: [ids[1], 'CASE-104', 'case-104', ids[1]] });
    const firstRead = await post(url(s, 'scans'), saved);
    assert.equal(firstRead.scannedCount, 2);
    assert.equal(firstRead.extraCount, 1);
    assert.deepEqual(firstRead.list.map(x => x.result), ['matched', 'unknown', 'duplicate', 'duplicate']);
    const receipt = await check('sessions.scan', saved.requestKey);
    assert.doesNotMatch(JSON.stringify(receipt), /CASE-104|case-104|TEST-BOARD|cost|internalNote/);
    const original = firstRead.list[0].scanId;
    await reverse(s, original, warehouse, 403);
    await reverse(s, original);
    assert.deepEqual(await post(url(s, 'scans'), saved), firstRead);
    assert.equal((await read(s)).summary.scannedCount, 1);
    const replacement = (await scan(s, [ids[1]])).list[0].scanId;
    assert.notEqual(original, replacement);
    await reverse(s, original, boss, 409);
    await reverse(s, firstRead.list[1].scanId);
    const reversed = await read(s, { state: 'undone' });
    assert.equal(reversed.total, 2);
    assert.equal(reversed.summary.extraCount, 0);
    assert.equal(reversed.list[1].unitId, ids[1]);
    assert.equal(reversed.list[1].reason, '选错实物');
    assert.equal((await read(s)).summary.scannedCount, 2);
    await scan(s, Array(101).fill('SK-A'), boss, 400);
    await scan(s, ['A-ONE\nA-TWO'], boss, 400);
    await scan(s, ['ABCD', 'https://invalid.invalid/'], boss, 400);
    await scan(s, ['ABCD'], sales, 403);
    await add('DUPE-SN-777');
    await add('DUPE-SN-777', second.id);
    await scan(s, [ids[2], 'DUPE-SN-777'], boss, 409);
    assert.equal((await read(s)).summary.scannedCount, 2);
    const many = await scan(s, Array.from({ length: 100 }, (_, i) => 'OUTSIDE-' + i));
    assert.equal(many.extraCount, 100);
    assert.equal((await read(s, { state: 'extra', page: 5 })).list.length, 20);
  });

  await t.test('结盘期间补扫或移出需要再次确认，结果快照区分未盘和变动，差异历史并发只接受一个版本', async () => {
    const s = await open(fixture, warehouse);
    const late = await add('STOCK-DURING-A');
    // 盘点检索同时匹配设备 UUID。尾号带 Q，避免随机设备编号也命中这个测试样本。
    const input = await scan(s, [ids[0], late, 'NEW-PART-Q30'], warehouse);
    assert.equal(input.list[1].result, 'out_of_scope');
    assert.equal(input.list[1].message, '开盘后才进入范围');
    const before = await review(s);
    await scan(s, [ids[1]]);
    await post(url(s, 'close'), data({ version: before.version }), boss, 409);
    const afterScan = await review(s);
    const unit = await get('/units/' + ids[2]);
    await call('PATCH', '/units/' + ids[2] + '/withdrawal',
      { withdrawn: true, reason: '变动清单核对', cycle: unit.withdrawalCycle }, boss.token);
    await post(url(s, 'close'), data({ version: afterScan.version }), boss, 409);
    const changed = await read(s, { state: 'changed' });
    assert.equal(changed.total, 1);
    assert.equal(changed.list[0].unitId, ids[2]);
    assert.equal(changed.list[0].to, 'withdrawn');
    const counts = await review(s);
    assert.equal(counts.changedCount, 1);
    assert.equal(counts.scannedCount, 2);
    assert.equal(counts.missingCount, s.expectedCount - 3);
    const prev = await meter();
    const payload = data({ version: counts.version });
    const result = await post(url(s, 'close'), payload);
    assert.equal((await check('sessions.close', payload.requestKey)).reportId, result.reportId);
    assert.deepEqual(await post(url(s, 'close'), payload), result);
    await reverse(s, input.list[0].scanId, boss, 409);
    await get(url(s, 'review'), {}, boss, 409);
    assert.equal((await get(resultUrl(result, 'extra'), { target: '1' })).code, 'NEW-PART-Q30');
    assert.equal((await get(url(s, 'extra'), { target: input.list[2].scanId })).code, 'NEW-PART-Q30');
    await get(resultUrl(result, 'extra'), { target: '2' }, boss, 404);
    const pending = await items(result, { state: 'todo' });
    assert.equal(pending.total, counts.missingCount + 2);
    assert.equal(pending.summary.openCount, pending.total);
    assert.equal((await items(result, { state: 'scanned' })).total, 2);
    assert.equal((await items(result, { state: 'extra' })).total, 2);
    assert.equal((await items(result, { state: 'changed' })).list[0].to, 'withdrawn');
    assert.doesNotMatch(JSON.stringify(pending), /2307\.89|内部验收|TEST-BOARD|NEW-PART-Q30|supplier|wholesale|agentBase|unitCost/);
    const target = pending.list[0].target;
    const historyUrl = resultUrl(result, 'resolutions');
    const historyQuery = { type: 'unit', target };
    const decision = { ...historyQuery, previous: 'new', note: '现场记录，仅店内可见', resolution: 'found' };
    await post(historyUrl, data({ ...decision, target: ids[2] }), boss, 400);
    await post(historyUrl, data({ ...decision, resolution: 'handled' }), boss, 400);
    await post(historyUrl, data(decision), sales, 403);
    const pair = [data(decision), data({ ...decision, resolution: 'lost' })];
    const res = await Promise.all(pair.map((payload, i) => rawPost(historyUrl, payload, i ? warehouse : boss)));
    assert.deepEqual(res.map(x => x.statusCode).sort(), [200,409]);
    const success = res.findIndex(r => r.statusCode === 200);
    const latest = await get(historyUrl, historyQuery);
    assert.equal(latest.total, 1);
    assert.equal(latest.previous, res[success].json().data.resolutionId);
    const tracked = await check('records.resolve', pair[success].requestKey, success ? warehouse : boss);
    assert.equal(tracked.resolutionId, latest.previous);
    await items(result, { state: 'todo', version: pending.summary.version }, boss, 409);
    assert.equal((await items(result, { state: 'todo' })).total, pending.total - 1);
    const back = await post(historyUrl, data({ ...decision, previous: latest.previous, resolution: 'pending' }));
    const first = await get(historyUrl, { ...historyQuery, pageSize: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.previous, back.resolutionId);
    assert.equal(first.list[0].resolution, 'pending');
    assert.equal((await items(result, {})).total, pending.total);
    const handle = data({ type: 'extra', target: '1', resolution: 'handled', previous: 'new', note: '移交到店登记' });
    await post(historyUrl, { ...handle, target: '-1' }, boss, 400);
    await post(historyUrl, { ...handle, target: '01' }, boss, 400);
    await post(historyUrl, { ...handle, target: '2' }, boss, 400);
    await post(historyUrl, handle);
    assert.equal((await items(result, { state: 'done' })).total, 1);
    assert.equal((await board({ bucket: 'todo', keyword: result.reportId })).list[0].openCount, pending.total - 1);
    assert.equal(await meter(), prev);
    const moved = await get('/units/' + ids[2]);
    await call('PATCH', '/units/' + ids[2] + '/withdrawal',
      { withdrawn: false, reason: '恢复实机', cycle: moved.withdrawalCycle }, boss.token);
    const fixed = (await items(result, { state: 'changed' })).list[0];
    assert.equal(fixed.status, 'in_stock');
    assert.equal(fixed.to, 'withdrawn');
    // 兼容旧详情和旧盘点接口，同时检查精简权限下序列号、异常编号和内部意见的隔离。
    const { rows: [saved] } = await owner.query("SELECT permissions,visible_fields FROM roles WHERE role_key='warehouse'");
    try {
      await owner.query("UPDATE roles SET visible_fields='[]' WHERE role_key='warehouse'");
      assert.equal((await board({ keyword: fixture.note }, warehouse)).total, 0);
      const history = await get(historyUrl, historyQuery, warehouse);
      assert.equal(history.list.length, 2);
      assert.equal(history.list[0].note, undefined);
      const legacy = await get(records + '/' + result.reportId, {}, warehouse);
      const prior = await get(url(s, 'units'), { state: 'extra' }, warehouse);
      await get(resultUrl(result, 'extra'), { target: '1' }, warehouse, 403);
      await get(url(s, 'extra'), { target: input.list[2].scanId }, warehouse, 403);
      const view = await items(result, { state: 'extra' }, warehouse);
      assert.doesNotMatch(JSON.stringify([legacy, prior, view, history]), /配件柜中层|现场记录|移交到店|NEW-PART-Q30|STOCK-DURING|TEST-BOARD|2307\.89/);
      assert.equal((await items(result, { state: 'extra', keyword: 'NEW-PART-Q30' }, warehouse)).total, 0);
      const byTail = await items(result, { state: 'extra', keyword: 'Q30' }, warehouse);
      assert.equal(byTail.total, 1);
      assert.equal(byTail.list[0].target, '1');
      assert.equal(byTail.list[0].code, 'NE****Q30');
      const byDevice = await items(result, { state: 'extra', keyword: late.slice(0, 8) }, warehouse);
      assert.equal(byDevice.total, 1);
      assert.equal(byDevice.list[0].unitId, late);
      await owner.query("UPDATE roles SET permissions='[\"stocktake:do\"]' WHERE role_key='warehouse'");
      await board({}, warehouse, 403);
      await items(result, {}, warehouse, 403);
      await get(records + '/' + result.reportId, { view: 'stamp' }, warehouse, 403);
    } finally {
      await owner.query("UPDATE roles SET permissions=$1,visible_fields=$2 WHERE role_key='warehouse'",
        [JSON.stringify(saved.permissions),JSON.stringify(saved.visible_fields)]);
    }
  });
  await require('./stocktake-page')(t, { ...context, ids, first, fixture, open, read, items, scan, add, post });
};

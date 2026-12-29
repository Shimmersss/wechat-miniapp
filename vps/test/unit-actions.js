const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openPage, tap } = require('./page-driver');

const route = 'packages/staff/inventory/detail';
const listRoute = 'packages/staff/inventory/list';
function disconnect(driver, suffix, before = false) {
  const send = driver.wx.request, calls = [];
  driver.wx.request = options => {
    if (options.method === 'GET' || !options.url.endsWith(suffix)) return send(options);
    const record = { payload: { ...options.data } };
    calls.push(record);
    const lost = () => options.fail({ errMsg: 'request:fail timeout' });
    if (before) return lost();
    send({ ...options, success: res => { record.code = res.statusCode; lost(); } });
  };
  return calls;
}
async function save(driver) {
  const job = driver.page.onSave();
  assert.equal(driver.modals.length, 1);
  driver.confirm();
  await job;
  await driver.idle();
}

module.exports = async function unitActions(t, ctx) {
  const { id, call, app, owner, warehouse, boss, sales, customer, upload } = ctx;
  const request = (method, suffix, body, who = boss, expected = 200) =>
    call(method, '/units' + suffix, body, who.token, expected);
  const current = () => request('GET', '/' + id, {});
  const check = (operation, requestKey, who, code) => request('POST', '/reconcile', { operation, requestKey }, who, code);
  const open = (test, role = boss, storage, platform) =>
    openPage(test, { app, token: role.token, route, query: { id }, storage, platform });
  const logs = async () => (await owner.query('SELECT count(*)::int AS n FROM audit_logs WHERE object_id=$1',[id])).rows[0].n;
  const submit = (params = {}) => ({ view:'work', requestKey:randomUUID(), reason:'确认库存调整', ...params });

  await t.test('库存改价并发重放只改变一个版本，错内容、越权、异人核对与迟到请求均隔离', async () => {
    const before = await current(), prior = await logs();
    const payload = submit({ priceVersion:before.priceVersion, retail:before.retail + 12 });
    const write = (body, who, status) => request('PATCH', '/' + id + '/price', body, who, status);
    await write(payload, sales, 403);
    await write({ ...payload, view:undefined }, boss, 400);
    await write({ ...payload, requestKey:'' }, boss, 400);
    await write({ ...payload, requestKey:{ id } }, boss, 400);
    await write({ ...payload, retail:-1 }, boss, 400);
    await check('price', payload.requestKey, customer, 403);
    await check('bad', payload.requestKey, boss, 400);
    const [a,b] = await Promise.all([write(payload),write(payload)]);
    assert.deepEqual(a,b);
    assert.deepEqual(a,{ operation:'price', id, state:'committed' });
    assert.equal((await current()).priceVersion,before.priceVersion + 1);
    assert.equal(await logs(),prior + 1);
    await write({ ...payload, retail:before.retail },boss,409);
    await check('edit',payload.requestKey,boss,409);
    assert.deepEqual(await check('price',payload.requestKey),a);
    assert.equal((await check('price',payload.requestKey,warehouse)).state,'closed');
    const late = submit({ priceVersion:before.priceVersion+1, wholesale:before.wholesale+21 });
    assert.equal((await check('price',late.requestKey)).state,'closed');
    await write(late,boss,409);
    assert.equal((await current()).wholesale,before.wholesale);
    const flags = { showInShop:false };
    await request('PATCH','/'+id+'/share-flags',submit(flags),boss,400);
    await request('PATCH','/'+id+'/withdrawal',submit({withdrawn:true,cycle:before.withdrawalCycle}),warehouse,403);
    await request('DELETE','/'+id,submit(),warehouse,403);
  });

  await t.test('回执写入出错时，改价、版本和审计一起回滚，之后核对可封存原编号', async () => {
    const prev = await current(), count = await logs();
    const payload = submit({ priceVersion:prev.priceVersion, retail:prev.retail + 1 });
    const url = '/api/v1/units/' + id + '/price';
    await owner.query("ALTER TABLE unit_submissions ADD CONSTRAINT exercise_rollback CHECK (request_key <> '" + payload.requestKey + "')");
    try {
      const response = await app.inject({ method:'PATCH', url,
        headers:{authorization:'Bearer ' + boss.token}, payload });
      assert.ok(response.statusCode >= 400);
      assert.equal((await current()).retail,prev.retail);
      assert.equal((await current()).priceVersion,prev.priceVersion);
      assert.equal(await logs(),count);
    } finally {
      await owner.query('ALTER TABLE unit_submissions DROP CONSTRAINT exercise_rollback');
    }
    assert.equal((await check('price',payload.requestKey)).state,'closed');
    await request('PATCH','/'+id+'/price',payload,boss,409);
  });

  await t.test('改价已入账但网络中断，重进档案只核对原编号，未送达的表单继续保留', async test => {
    const warnings = [], storage = new Map();
    const d = await open(test,boss,storage,{
      enableAlertBeforeUnload({message}) { warnings.push(message); }, disableAlertBeforeUnload() { warnings.push(''); }
    });
    const price = d.page.data.detail.retail + 77.35;
    const calls = disconnect(d, '/price');
    await d.page.openEditor('price');
    d.page.onPriceInput(tap({index:0},String(price)));
    assert.ok(warnings.at(-1));
    await save(d);
    assert.equal(calls[0].code,200);
    const row = d.load('utils/unit-pending').read(d.page.data.user);
    assert.deepEqual(Object.keys(storage.get(d.load('utils/unit-pending').keyFor(d.page.data.user))).sort(),['at','id','operation','requestKey']);
    assert.ok(d.page.data.receipt.same);
    assert.match(d.load('utils/dashboard-todos').withDrafts([],d.page.data.user).find(x=>x.key==='pendingInventory').url,/inventory\/detail\?id=/);
    await d.page.onSave();
    assert.equal(d.modals.length,0);
    assert.equal(calls.length,1);
    assert.equal((await current()).retail,price);
    const reopened = await open(test,boss,storage);
    assert.equal(reopened.page.data.receipt.label,row.label);
    await Promise.all([reopened.page.onCheckReceipt(),reopened.page.onCheckReceipt()]);
    assert.equal(reopened.requests.filter(r=>r.url.endsWith('/units/reconcile')).length,1);
    assert.equal(reopened.requests.some(r=>r.method==='PATCH'),false);
    assert.equal(reopened.page.data.receipt,null);
    assert.equal(reopened.page.data.detail.retail,price);

    const second = await open(test,boss,storage);
    const missed = disconnect(second,'/details',true);
    await second.page.openEditor('edit');
    second.page.onFormInput(tap({key:'customerDesc'},'待核对的说明'));
    await save(second);
    assert.ok(second.page.data.receipt);
    await second.page.onCheckReceipt();
    assert.equal(second.page.data.editor.changes.customerDesc,'待核对的说明');
    assert.equal(second.page.data.receipt,null);
    await request('PATCH','/'+id+'/details',missed[0].payload,boss,409);
    assert.equal(missed.length,1);
  });

  await t.test('两个终端改到同一字段时逐项选择，未冲突内容自动带回，确认前不写入', async test => {
    const a = await open(test,boss), b = await open(test,warehouse);
    for (const d of [a,b]) await d.page.openEditor('edit');
    a.page.onAttribute({detail:{key:'battery',value:85}});
    a.page.onFormInput(tap({key:'condition',value:'new'}));
    b.page.onAttribute({detail:{key:'battery',value:87}});
    b.page.onFormInput(tap({key:'customerDesc'},'已核对屏幕和边框'));
    await save(a);
    assert.equal(a.page.data.detail.battery,85);
    await save(b);
    assert.equal(b.requests.filter(x=>x.method==='PATCH').at(-1).status,409);
    assert.equal(b.page.data.editor.values.battery,87);
    await b.page.onCompareEdits();
    const review = b.page.data.editor.review;
    assert.ok(review);
    assert.deepEqual(Array.from(review.rows,r=>r.state),['conflict','local','remote']);
    assert.equal(review.rows[0].now,'85');
    assert.equal(review.rows[0].mine,'87');
    assert.equal(review.remaining,1);
    b.page.onApplyVersions();
    assert.ok(b.page.data.editor.conflict);
    b.page.onPickVersion(tap({index:0,choice:'now'}));
    assert.equal(b.page.data.editor.review.remaining,0);
    b.page.onPickVersion(tap({index:0,choice:'mine'}));
    assert.equal(b.page.data.editor.review.keeping,2);
    b.page.onApplyVersions();
    assert.equal(b.page.data.editor.original.battery,85);
    assert.equal(b.page.data.editor.values.battery,87);
    assert.equal(b.page.data.editor.condition,'new');
    assert.equal(b.page.data.editor.changes.customerDesc,'已核对屏幕和边框');
    assert.equal(b.page.data.editor.changes.condition,undefined);
    assert.equal((await current()).battery,85);
    await save(b);
    assert.equal(b.page.data.editor,null);
    const result = await current();
    assert.equal(result.battery,87);
    assert.equal(result.condition,'new');
    assert.equal(result.customerDesc,'已核对屏幕和边框');
    assert.equal(b.requests.filter(x=>x.method==='PATCH').length,2);
  });

  await t.test('同价合并，保留他人调价，连续遭遇版本冲突仍需确认，私密金额不写进本机回执', async test => {
    const d = await open(test);
    await d.page.openEditor('price');
    const original = d.page.data.detail;
    const edit = (key,value) => d.page.onPriceInput(tap({index:d.page.data.editor.rows.findIndex(x=>x.key===key)},String(value)));
    edit('retail',original.retail + 25);
    edit('agentBase',original.agentBase + 1);
    const other = async (params) => request('PATCH','/'+id+'/price',submit({priceVersion:(await current()).priceVersion,...params}));
    await other({retail:original.retail+25,wholesale:original.wholesale+1});
    await save(d);
    await d.page.onCompareEdits();
    assert.deepEqual(Array.from(d.page.data.editor.review.rows,x=>x.state),['local','remote','equal']);
    d.page.onApplyVersions();
    await other({agentBase:original.agentBase+3});
    await save(d);
    await d.page.onCompareEdits();
    assert.equal(d.page.data.editor.review.remaining,1);
    d.page.onBackToConflict();
    assert.equal(d.page.data.editor.review,null);
    await d.page.onCompareEdits();
    d.page.onPickVersion(tap({index:0,choice:'now'}));
    d.page.onApplyVersions();
    assert.equal(d.page.data.editor.touched,false);
    await d.page.onSave();
    assert.equal(d.modals.length,0);
    assert.equal((await current()).agentBase,original.agentBase+3);
  });

  await t.test('公开相册冲突时保留新文件，不复用已移除的旧实拍，真实上传后再次保存', async test => {
    const fresh = async color => upload(await require('sharp')({
      create:{width:72,height:90,channels:3,background:color}
    }).png().toBuffer(),'public',{mediaType:'image',bizType:'unit'});
    const mine = await fresh('#a8d3cb'), remote = await fresh('#1e4b55');
    const d = await open(test);
    await d.page.openEditor('media');
    assert.ok(d.page.data.editor.initial.length);
    const editor = d.page.data.editor;
    d.page.edit({'editor.files':editor.files.concat(mine)});
    const write = submit({version:editor.version,fileIds:[remote.fileId]});
    const result = await request('PUT','/'+id+'/public-media',write);
    assert.deepEqual(result,await check('saveAlbum',write.requestKey));
    await save(d);
    await d.page.onCompareEdits();
    const [item] = d.page.data.editor.review.rows;
    assert.equal(item.state,'conflict');
    assert.deepEqual(Array.from(item.minePhotos,x=>x.id),[mine.fileId,remote.fileId]);
    d.page.onPickVersion(tap({index:0,choice:'mine'}));
    d.page.onApplyVersions();
    assert.ok(d.page.data.editor.files[0].cover);
    await save(d);
    assert.equal(d.page.data.editor,null);
    assert.deepEqual((await request('GET','/'+id+'/public-media',{})).files.map(x=>x.fileId),[mine.fileId,remote.fileId]);
  });

  await t.test('跨设备转发设置丢回执，列表重开核对，不依赖随后被修改的开关', async test => {
    const storage = new Map();
    const make = () => openPage(test,{app,token:boss.token,route:listRoute,storage});
    const d = await make();
    await d.page.startPicking('agent');
    const detail = await current();
    d.page.updateSelection([{ id, name:detail.name, shareAgent:detail.flags.shareAgent }]);
    const calls = disconnect(d,'/units/share-flags');
    const job = d.page.onAgentShare(tap({on:detail.flags.shareAgent?'0':'1'}));
    d.confirm();
    await job;
    assert.equal(calls[0].code,200);
    assert.equal(d.page.data.receipt.label,'批量转发设置');
    assert.equal(d.page.data.selectedCount,1);
    const later = await current();
    assert.equal(later.flags.shareAgent,!detail.flags.shareAgent);
    await request('PATCH','/'+id+'/share-flags',submit({
      shareAgent:detail.flags.shareAgent,expected:{flags:later.flags,priceVersion:later.priceVersion}
    }));
    const b = await make();
    await b.page.onCheckReceipt();
    assert.equal(b.page.data.receipt,null);
    assert.equal(b.requests.filter(r=>r.method==='PATCH').length,0);
    assert.equal((await current()).flags.shareAgent,detail.flags.shareAgent);
    assert.deepEqual(await check('flags.batch',calls[0].payload.requestKey),{
      operation:'flags.batch', updated:1,shareAgent:later.flags.shareAgent,state:'committed'
    });
  });
};

const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const sharp = require('sharp');
const {openPage,tap} = require('./page-driver');

async function authorize(d,method) {
  const done = d.page[method]();
  await d.idle();
  d.confirm();
  await done;
  await d.idle();
}
function discard(d,method,suffix,early=false) {
  const send = d.wx.request;
  const calls = [];
  d.wx.request = options => {
    if (options.method!==method || !options.url.endsWith(suffix)) return send(options);
    calls.push(options.data);
    const timeout=()=>options.fail({errMsg:'request:fail timeout'});
    if (early) return timeout();
    send({...options,success:r=>{
      calls.at(-1).httpStatus = r.statusCode;
      timeout();
    }});
  };
  return calls;
}

module.exports = async function handling(t,context) {
  const {app,owner,call,boss,warehouse,customer,upload,order,detail,fail,submit,shipment,verify,post}=context;
  const open=(test,id,tab='shipments',actor=boss,storage)=>openPage(test,{
    app,token:actor.token,route:'packages/staff/purchase/detail',query:{id,tab},storage
  });
  const proof=async(purpose='acceptance_receipt')=>upload(
    await sharp({create:{width:32,height:36,channels:3,background:'#1c675a'}}).png().toBuffer(),'internal',{bizType:purpose}
  );
  await t.test('绑定、签收和删除丢回执，页面只核对一次提交，作废后仍能查到原操作结果',async test=>{
    const po=await order(1,undefined,false);
    const d=await open(test,po.id);
    const {page:p,storage}=d;
    const bound=discard(d,'POST','/shipments');
    const trackingNo=shipment().trackingNo;
    p.onAddShipment();
    p.onTracking(tap({},trackingNo));
    await authorize(d,'onSaveShipment');
    assert.equal(bound[0].httpStatus,200);
    assert.equal(p.data.work.kind,'bind');
    assert.equal(p.data.parcel.trackingNo,trackingNo);
    assert.equal(JSON.stringify(p.data.work).includes(trackingNo),false);
    p.onTracking(tap({},'CHANGE999'));
    assert.equal(p.data.parcel.trackingNo,trackingNo);
    await p.onSaveShipment();
    assert.equal(bound.length,1);
    await p.onCheckWork();
    assert.equal(p.data.work,null);
    assert.equal(p.data.sheet,'');
    assert.equal(p.data.detail.shipments.length,2);
    const parcel=p.data.detail.shipments.find(s=>s.trackingNo===trackingNo);
    const result=await verify('bind',bound[0].requestKey);
    assert.equal(result.id,parcel.id);
    assert.equal(result.poId,po.id);
    assert.equal(result.trackingNo,undefined);
    const signed=discard(d,'POST','/receive');
    p.onReceive(tap({id:parcel.id}));
    const photo=await proof();
    p.change({photo});
    p.onNote(tap({},'只在当前表单暂存的外包装备注'));
    await authorize(d,'onSaveShipment');
    assert.equal(signed[0].httpStatus,200);
    assert.equal(p.data.work.kind,'receive',p.data.issue);
    assert.equal(p.data.photo.fileId,photo.fileId);
    const key=[...storage.keys()].find(x=>x.endsWith(':handling'));
    assert.deepEqual(Object.keys(storage.get(key)).sort(),['at','kind','poId','requestKey']);
    const tasks=d.load('utils/dashboard-todos').withDrafts([],p.data.user);
    assert.ok(tasks.some(x=>x.key==='pendingHandling'));
    const board=await openPage(test,{app,token:boss.token,route:'packages/staff/purchase/list',storage});
    assert.equal(board.page.data.pending[0].kind,'receive');
    await board.page.onCheck(tap({kind:'receive'}));
    assert.equal(board.page.data.pending.length,0);
    assert.ok(board.navigation.at(-1).includes('tab=shipments'));
    const row=(await detail(po.id)).shipments.find(s=>s.id===parcel.id);
    assert.equal(row.note,'只在当前表单暂存的外包装备注');
    assert.equal(row.receipt.fileId,photo.fileId);
    const back=await open(test,po.id,'lines',boss,storage);
    const deleted=discard(back,'DELETE',po.id);
    await authorize(back,'onRemove');
    assert.equal(deleted[0].httpStatus,200);
    assert.equal(back.page.data.work.kind,'void');
    const reopened=await open(test,po.id,'lines',boss,storage);
    assert.ok(reopened.page.data.hold);
    assert.equal(reopened.page.data.detail,null);
    assert.ok(!reopened.requests.some(r=>r.url.endsWith(po.id)));
    await reopened.page.onAccept(tap({}));
    assert.equal(reopened.navigation.length,0);
    await reopened.page.onCheckWork();
    assert.equal(reopened.page.data.work,null);
    assert.match(reopened.navigation.at(-1),/purchase\/list/);
    const checked=await verify('receive',signed[0].requestKey);
    assert.deepEqual(Object.keys(checked).sort(),['kind','poId','purchaseStatus','received','shipmentId','state'].sort());
    assert.equal(checked.received,true);
    assert.equal((await verify('void',deleted[0].requestKey)).deleted,true);
    await verify('void',deleted[0].requestKey,warehouse,403);
    await verify('receive',signed[0].requestKey,customer,403);
    assert.equal((await verify('receive',signed[0].requestKey,warehouse)).state,'closed');
    assert.equal(signed.length,1);
    assert.equal(deleted.length,1);
  });
  await t.test('先核对未送达请求会封存编号，版本冲突后刷新保留输入，重复签收不得覆盖原凭证',async test=>{
    const po=await order(1,undefined,false);
    const d=await open(test,po.id);
    const p=d.page;
    const missed=discard(d,'POST','/receive',true);
    const id=po.shipment.id,url='/shipments/'+id+'/receive';
    p.onReceive(tap({id}));
    p.onNote(tap({},'保留说明'));
    await authorize(d,'onSaveShipment');
    await p.onCheckWork();
    assert.equal(p.data.work,null);
    assert.equal(p.data.note,'保留说明');
    assert.equal(p.data.sheet,'receive');
    await post(url,missed[0],boss,409);
    const other=await post('/purchase-orders/'+po.id+'/shipments',{
      ...shipment(),version:po.version,requestKey:randomUUID()
    });
    const stale=await open(test,po.id);
    const challenge=stale.page;
    challenge.onReceive(tap({id}));
    challenge.onNote(tap({},'稍后再核对'));
    await post('/purchase-orders/'+po.id+'/shipments',{...shipment(),version:challenge.data.detail.version});
    await authorize(stale,'onSaveShipment');
    assert.equal(challenge.data.conflict,true);
    assert.equal(challenge.data.work,null);
    await challenge.onRefreshWork();
    assert.equal(challenge.data.conflict,false);
    assert.equal(challenge.data.note,'稍后再核对');
    const version=challenge.data.detail.version, requestKey=randomUUID();
    const data={reason:'已收货',version,requestKey};
    await post(url,{...data,version:undefined},boss,400);
    await post(url,{...data,receiptFileId:(await proof('loan_handover')).fileId},boss,403);
    const image=await proof();
    await post(url,{...data,receiptFileId:image.fileId},warehouse,403);
    const payload={...data,receiptFileId:image.fileId};
    const responses=await Promise.all([post(url,payload),post(url,payload)]);
    assert.deepEqual(responses[0],responses[1]);
    await post(url,{...payload,note:'覆盖'},boss,409);
    await verify('dispute',requestKey,boss,409);
    const latest=await detail(po.id);
    await post(url,{...payload,requestKey:randomUUID(),version:latest.version},boss,409);
    await post('/shipments/'+other.id+'/receive',{...payload,requestKey:randomUUID(),version:latest.version},boss,409);
    await authorize(stale,'onSaveShipment');
    await challenge.onRefreshWork();
    assert.equal(challenge.data.conflict,true);
    assert.match(challenge.data.issue,/已签收/);
    assert.equal(challenge.data.note,'稍后再核对');
    const r=await owner.query('SELECT count(*)::int n FROM purchase_submissions WHERE actor_id=$1 AND request_key=$2',[boss.user.id,requestKey]);
    assert.equal(r.rows[0].n,1);
  });
  await t.test('验收争议与退货核对保持原页面上下文，只写两条处理记录，历史回执不含原备注',async test=>{
    const po=await order(1);
    const {itemIds:[id]}=await submit(po,[fail(po,'PUR-ACT-9010')]);
    const d=await open(test,po.id,'journal');
    const p=d.page;
    const calls=discard(d,'POST','/resolve');
    for (const kind of ['dispute','return']) {
      await p.onRecord(tap({id}));
      p.onDecision(tap({value:kind}));
      p.onNote(tap({},'门店核对说明'));
      await authorize(d,'onResolve');
      assert.equal(calls.at(-1).httpStatus,200);
      assert.equal(p.data.work.kind,kind,p.data.issue);
      assert.equal(p.data.note,'门店核对说明');
      await p.onCheckWork();
      assert.equal(p.data.work,null);
      assert.equal(p.data.history[0].resolution,kind==='return'?'returned':'dispute');
      const recovered=await verify(kind,calls.at(-1).requestKey);
      assert.equal(recovered.itemId,id);
      assert.equal(recovered.resolved,true);
      assert.equal(JSON.stringify(recovered).includes('门店核对说明'),false);
    }
    assert.equal(calls.length,2);
    const result=await owner.query('SELECT action FROM acceptance_decisions WHERE item_id=$1 ORDER BY action',[id]);
    assert.deepEqual(result.rows.map(r=>r.action),['dispute','return']);
  });
};

const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const sharp = require('sharp');

module.exports = async function parcels(t,ctx) {
  const {app,owner,boss,warehouse,customer,post,order,shipment,detail,verify,upload} = ctx;
  const preview=(items,who=boss,status)=>post('/shipments/preview',{items},who,status);
  const save=(data,who=boss,status)=>post('/shipments/receive-batch',data,who,status);
  const unbox=()=>order(3,undefined,false);
  const fields=po=>({trackingNo:po.shipment.trackingNo});
  const payload=(items,plan)=>({items,reviewVersion:plan.reviewVersion,requestKey:randomUUID(),reason:'确认包裹到店'});
  const add=(po,row)=>post('/purchase-orders/'+po.id+'/shipments',row);
  const state=async ids=>(await owner.query("SELECT status,receipt_note,receipt_file_id FROM shipments WHERE id=any($1) ORDER BY id",[ids])).rows;
  const receipt=async()=>upload(await sharp({create:{width:32,height:32,channels:3,background:'#887711'}}).png().toBuffer(),'internal',{bizType:'acceptance_receipt'});

  await require('./parcel-page')(t,{...ctx,receipt});
  await t.test('收货核对按运单精确命中，重号先选承运商，重复和已签项不获得可提交版本',async()=>{
    const a=await unbox(), b=await unbox(), c=await order(1);
    const shared=fields(a);
    const extra=await add(b,{carrier:'JD',trackingNo:shared.trackingNo.toLowerCase()});
    const one={...shared,carrier:'JD'};
    const list=[shared,one,{...shared,carrier:'SF'},one,fields(c),{trackingNo:'SF00012345'}];
    const check=await preview(list,warehouse);
    assert.equal(check.total,6);
    assert.equal(check.ready,2);
    assert.equal(check.orders,2);
    assert.equal(check.reviewVersion,null);
    assert.deepEqual(check.list.map(x=>x.state),['choose','ready','ready','duplicate','signed','missing']);
    assert.deepEqual(check.list[0].options.map(x=>x.carrier),['JD','SF']);
    assert.equal(check.list[1].id,extra.id);
    assert.equal(check.list[3].first,2);
    assert.equal(check.list[4].signedAt!=null,true);
    assert.doesNotMatch(JSON.stringify(check),/supplier|remark|cost|unitCost|receiptFileId|note|price/i);
    await preview(list,customer,403);
    await preview([{}],boss,400);
    await preview([{...one,receiptFileId:randomUUID()}],boss,400);
    await preview([{trackingNo:'1234'}],boss,400);
    await preview([{trackingNo:' ＳＦ１０１００００Ｑ '}],warehouse);
    await preview(Array(51).fill(one),boss,400);
    const clean=[list[2],one];
    const verified=await preview(clean);
    const draft=payload(clean,verified);
    await save(draft,warehouse,409);
    await save({...draft,items:clean.slice().reverse()},boss,409);
    await save({...draft,items:list},boss,409);
    await save({...draft,items:[{...one,carrier:'JD',cost:1}]},boss,400);
    await save({...draft,reason:''},boss,400);
    assert.equal((await detail(a.id)).status,'in_transit');
    assert.equal((await detail(b.id)).status,'in_transit');
    const res=await save(draft);
    assert.deepEqual(res.orders.map(x=>x.poId),[a.id,b.id]);
    assert.equal(res.signed,2);
    assert.equal((await detail(b.id)).shipments.find(x=>x.id===b.shipment.id).status,'in_transit');
  });

  await t.test('多张采购单、同单分箱一次签收，按行认领内部图片，原编号查回执不重复签收或入库',async()=>{
    const [po,b]=await Promise.all([unbox(),unbox()]);
    const more=shipment();
    const x=await add(po,more);
    const items=[fields(po),fields(b),{trackingNo:more.trackingNo}];
    const plan=await preview(items);
    assert.equal(plan.ready,3);
    assert.equal(plan.orders,2);
    const photo=await receipt();
    const draft=payload(items,plan);
    const photoRow={...items[1],receiptFileId:photo.fileId,note:'外包装无损'};
    await save({...draft,items:[photoRow,photoRow,photoRow]},boss,400);
    await save({...draft,items:[items[0],photoRow,{...items[2],receiptFileId:randomUUID()}]},boss,403);
    const ids=[po.shipment.id,x.id,b.shipment.id];
    assert.ok((await state(ids)).every(x=>x.status==='in_transit'));
    draft.items[1]=photoRow;
    const replies=await Promise.all([save(draft),save(draft)]);
    assert.deepEqual(replies[0],replies[1]);
    assert.equal(replies[0].proofs,1);
    assert.deepEqual(replies[0].orders.map(x=>x.signed),[2,1]);
    const rows=await state(ids);
    assert.ok(rows.every(x=>x.status==='signed'));
    const signed=rows.filter(x=>x.receipt_file_id);
    assert.equal(signed.length,1);
    assert.equal(signed[0].receipt_note,'外包装无损');
    assert.equal(signed[0].receipt_file_id,photo.fileId);
    for (const who of [po,b]) {
      const checked=await detail(who.id);
      assert.equal(checked.status,'arrived');
      assert.equal(checked.lines[0].received,0);
    }
    const logs=await owner.query("SELECT request_id FROM audit_logs WHERE action='采购运单人工签收' AND object_id=ANY($1)",[ids]);
    assert.equal(logs.rows.length,3);
    assert.equal(new Set(logs.rows.map(x=>x.request_id)).size,1);
    await save({...draft,items:[fields(po),fields(b),items[2]]},boss,409);
    await verify('bind',draft.requestKey,boss,409);
    const recovered=await verify('batchReceive',draft.requestKey);
    assert.deepEqual(recovered,{...replies[0],state:'committed'});
    assert.doesNotMatch(JSON.stringify(recovered),/trackingNo|receiptFile|外包装/);
    assert.equal((await verify('batchReceive',draft.requestKey,warehouse)).state,'closed');
    await verify('batchReceive',draft.requestKey,customer,403);
  });

  await t.test('第二件落库失败时，第一件的状态、采购版本、审计与批次回执也一并回滚',async()=>{
    const a=await unbox(), b=await unbox();
    const ids=[a.shipment.id,b.shipment.id], items=[fields(a),fields(b)];
    const data=payload(items,await preview(items));
    // 约束只针对本测试创建的后一件包裹，强制实际 UPDATE 在批处理中途失败。
    assert.match(ids[1],/^[a-f0-9-]{36}$/);
    assert.match((await owner.query('select current_database() name')).rows[0].name,/_test$/);
    await owner.query("ALTER TABLE shipments ADD CONSTRAINT fail_last_parcel_test CHECK (id<>'"+ids[1]+"' OR status<>'signed')");
    try { await save(data,boss,400); }
    finally { await owner.query('ALTER TABLE shipments DROP CONSTRAINT fail_last_parcel_test'); }
    assert.ok((await state(ids)).every(x=>x.status==='in_transit'));
    assert.equal((await detail(a.id)).version,a.version);
    assert.equal((await owner.query("SELECT 1 FROM audit_logs WHERE action='采购运单人工签收' AND object_id=ANY($1)",[ids])).rowCount,0);
    assert.equal((await owner.query('SELECT 1 FROM purchase_submissions WHERE request_key=$1',[data.requestKey])).rowCount,0);
    assert.equal((await verify('batchReceive',data.requestKey)).state,'closed');
  });
  await t.test('签收前重查整批快照，先核对能封存迟到的写请求，多人反序提交同一组包裹只有一次成功',async()=>{
    const [a,b]=await Promise.all([unbox(),unbox()]);
    const items=[fields(a),fields(b)], original=payload(items,await preview(items));
    assert.equal((await verify('batchReceive',original.requestKey)).state,'closed');
    await save(original,boss,409);
    const prior=await preview(items);
    await add(a,shipment());
    await save(payload(items,prior),boss,409);
    assert.ok((await state([a.shipment.id,b.shipment.id])).every(s=>s.status==='in_transit'));
    const reversed=items.slice().reverse();
    const send=async (who,items)=>{
      const input=payload(items,await preview(items,who));
      return () => app.inject({method:'POST',url:'/api/v1/shipments/receive-batch',headers:{authorization:'Bearer '+who.token},payload:input});
    };
    const calls=await Promise.all([send(boss,items),send(warehouse,reversed)]);
    const res=await Promise.all(calls.map(run=>run()));
    assert.deepEqual(res.map(r=>r.statusCode).sort(),[200,409]);
    const records=await owner.query("SELECT DISTINCT signed_by FROM shipments WHERE id=ANY($1) AND status='signed'",[[a.shipment.id,b.shipment.id]]);
    assert.equal(records.rowCount,1);
  });
};

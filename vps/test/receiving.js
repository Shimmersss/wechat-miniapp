const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { isImei } = require('../../miniprogram/utils/validate');

function code(n, tac='99000510') {
  const prefix=tac+String(n).padStart(6,'0');
  return Array.from({length:10},(_,digit)=>prefix+digit).find(isImei);
}

module.exports=async function receiving(t,context) {
  const {app,call,owner,boss,warehouse,sales,customer,upload,today}=context;
  const post=(path,payload,role=boss,status)=>call('POST',path,payload,role.token,status);
  const get=(path,params={},role=boss,status)=>call('GET',path,params,role.token,status);
  const receipt=async color=>upload(await sharp({create:{width:72,height:48,channels:3,background:color}}).png().toBuffer(),'internal');
  const proof=await receipt('#008870'), again=await receipt('#aabb99');
  const supplier=await post('/suppliers',{name:'收货记录供应商'});
  const device=await post('/models',{category:'accessory',name:'折叠支架',brandLabel:'收货测试',series:'便携'});
  const form=await get('/models/'+device.id+'/form');
  const other=await post('/models',{category:'phone',name:'收货测试手机',brandLabel:'收货测试',series:'旗舰',
    tacs:['99000512'],tacSource:'测试设备外包装'});
  const shipment=()=>({carrier:'SF',trackingNo:'SF'+randomUUID().replace(/-/g,'')});
  const order=async (quantity=4,modelId=device.id,receive=true)=>{
    const created=await post('/purchase-orders',{supplierId:supplier.id,expectedAt:today,shipment:shipment(),
      lines:[{modelId,quantity,unitCost:'12.01',attributes:{color:'黑色'}}]});
    if (receive) await post('/shipments/'+created.shipment.id+'/receive',{reason:'确认签收'});
    return detail(created.id);
  };
  const detail=(id,role)=>get('/purchase-orders/'+id,{view:'overview'},role);
  const pass=(po,serialNo,file=proof)=>({
    lineId:po.lines[0].id,modelId:device.id,templateVersion:form.version,attributes:{grade:'99新',color:'黑色'},
    serialNo,retail:'29.30',wholesale:'24.50',agentBase:'24.60',receiptImages:[{fileId:file.fileId}],
    result:'pass',condition:'new',inspectionConfirmed:true
  });
  const fail=(po,sn)=>({...pass(po,sn),result:'fail',remark:'支架折页有裂纹',observedModel:'包装与型号不符'});
  const submit=(po,items,extra={},role=boss,status)=>post('/purchase-orders/'+po.id+'/acceptance',{
    requestKey:randomUUID(),version:po.version,items,declaredCount:items.length,partialConfirmed:true,partialReason:'分两箱到货',...extra
  },role,status);
  const history=(po,q={},role=boss,status)=>get('/purchase-orders/'+po.id+'/receipts',q,role,status);
  const photos=(id,role=boss,status)=>get('/acceptances/'+id+'/evidence',{},role,status);
  const decide=(id,action,data={},role=boss,status)=>post('/acceptances/'+id+'/resolve',{action,reason:'处理核对',...data},role,status);
  const verify=(kind,requestKey,role=boss,status)=>post('/purchase-orders/reconcile',{kind,requestKey},role,status);

  await t.test('混批核对按原顺序标出序列号与双卡冲突、可登记异常的型号差异，禁止泄漏型号采购成本',async()=>{
    const po=await post('/purchase-orders',{supplierId:supplier.id,expectedAt:today,shipment:shipment(),
      lines:[{modelId:device.id,quantity:5,unitCost:'8247.71'},{modelId:'iphone-air',quantity:3,unitCost:'3517.51'},
        {modelId:other.id,quantity:2,unitCost:'7425.08'}]});
    await post('/shipments/'+po.shipment.id+'/receive',{reason:'确认已收货'});
    const record=await detail(po.id);
    const [a,b,c]=record.lines.map(l=>l.id);
    const items=[
      {lineId:a,serialNo:'MIXED-SN-65'},
      {lineId:b,imei1:code(207),imei2:code(208)},
      {lineId:a,serialNo:'mixed-sn-65'},
      {lineId:b,imei1:code(209),imei2:code(210,'99000512')},
      {lineId:c,imei1:code(208)},
      {lineId:a,noSerialReason:'产品没有序列号'},
      {lineId:b,imei1:code(211,'99000512')},
      {lineId:a,serialNo:'MIXED-SN-67'},
    ];
    const path='/purchase-orders/'+po.id+'/verify',payload={version:record.version,items};
    const result=await post(path,payload,warehouse);
    assert.equal(result.validCount,2);
    assert.deepEqual(result.list.map(x=>x.index),[0,1,2,3,4,5,6,7]);
    assert.deepEqual(result.list.map(x=>x.canReject),[false,false,false,true,false,true,true,true]);
    assert.match(result.list[0].message,/第 3 台/);
    assert.match(result.list[4].message,/第 2 台/);
    assert.equal(result.list[3].verifiedModel,'收货测试手机');
    assert.equal(result.list[6].valid,false);
    assert.doesNotMatch(JSON.stringify(result),/MIXED|cost|8247|7425|3517|supplier|fileId/);
    await post(path,{...payload,version:po.version},warehouse,409);
    await post(path,{...payload,items:[{lineId:a,templateVersion:999999}]},warehouse,409);
    await post(path,{...payload,items:[{lineId:randomUUID()}]},warehouse,400);
    await post(path,payload,sales,403);
    assert.equal((await history(po)).total,0);
    assert.equal((await detail(po.id)).version,record.version);
  });

  await t.test('先签收、分批、实收数量、凭证与规格均由服务端约束，后一台错误整批不生成库存',async()=>{
    const waiting=await order(2,device.id,false);
    await submit(waiting,[pass(waiting,'WAIT-001')],{},boss,409);
    const po=await order(2);
    await submit(po,[pass(po,'R-A01')],{partialConfirmed:false},boss,400);
    await submit(po,[pass(po,'R-A01')],{declaredCount:2},boss,400);
    await submit(po,[pass(po,'R-A01'),{...pass(po,'R-A02'),receiptImages:[]}],{},boss,400);
    await submit(po,[pass(po,'R-A01'),{...pass(po,'R-A02'),attributes:{grade:'99新',color:'白色'}}],{},boss,400);
    await submit(po,[pass(po,'R-A01'),{...fail(po,'R-A02'),modelId:other.id}],{},boss,400);
    await submit(po,[fail(po,'R-A02'),fail(po,'r-a02')],{},boss,409);
    await submit(po,[pass(po,'R-A01')],{},sales,403);
    assert.equal((await history(po)).total,0);
    assert.equal((await detail(po.id)).version,po.version);
    assert.equal((await owner.query("SELECT count(*) FROM units WHERE serial_no='R-A01'")).rows[0].count,'0');
  });
  await t.test('同批通过和异常分开，回执可核对且不含供应商或原申请内容，版本变更阻断晚到批次',async()=>{
    const po=await order();
    const requestKey=randomUUID();
    const items=[pass(po,'R-FOLD-21'),fail(po,'R-FOLD-22'),fail(po,'R-FOLD-23')];
    const result=await submit(po,items,{requestKey});
    assert.equal(result.accepted,1);
    assert.equal(result.rejected,2);
    assert.equal((await verify('accept',requestKey)).batchId,result.batchId);
    assert.deepEqual(await submit(po,items,{requestKey}),result);
    await submit(po,[pass(po,'R-FOLD-24')],{},boss,409);
    const page=await history(po);
    assert.equal(page.counts.todo,2);
    assert.equal(page.counts.pass,1);
    assert.deepEqual(page.list.map(x=>x.id),result.itemIds);
    assert.deepEqual(page.list.map(x=>x.position),[1,2,3]);
    assert.ok(page.list.every(x=>x.partialReason==='分两箱到货'));
    assert.equal(page.list[1].reason,items[1].remark);
    // 小数点必须按字面匹配，随机编号中的 12-01 并不是金额。
    assert.doesNotMatch(JSON.stringify(page),/12\.01|收货记录供应商|fileId|receiptImages|templateVersion|unitCost|"cost"/);
    const row=await get('/units/'+result.unitIds[0]);
    assert.equal(row.cost,12.01);
    assert.equal(row.supplier,supplier.name);
    assert.equal(row.flags.showInShop,false);
    const initial=await photos(result.itemIds[1]);
    assert.equal(initial.initial[0].fileId,proof.fileId);
    assert.equal(initial.inbound.length,0);
    assert.equal((await photos(result.itemIds[1],warehouse)).initial.length,0);
    await photos(result.itemIds[1],customer,403);
    await history(po,{},sales,403);
    assert.equal((await history(po,{kind:'todo',keyword:'fold-22'})).total,1);
    assert.equal((await history(po,{kind:'todo',page:2,pageSize:1})).list[0].id,result.itemIds[2]);
    assert.equal((await detail(po.id)).exceptions.length,0);
    assert.equal((await detail(po.id)).unresolved,2);

    const another=await order(2);
    await submit(another,[fail(another,'R-FOLD-22')],{},boss,409);
    await submit(another,[fail(another,'R-FOLD-21')],{},boss,409);
    const [dispute,returned]=result.itemIds.slice(1);
    await decide(dispute,'dispute',{version:page.version,reason:'已联系供货方'});
    const recovery=await get('/purchase-orders/'+po.id+'/acceptance',{view:'overview',exceptionId:dispute});
    assert.equal(recovery.exceptions[0].reason,items[1].remark);
    assert.equal(recovery.exceptions[0].dispute,'已联系供货方');
    assert.equal(recovery.lines[0].unitCost,undefined);
    await get('/purchase-orders/'+another.id+'/acceptance',{view:'overview',exceptionId:dispute},boss,409);
    await decide(dispute,'dispute',{},boss,409);
    await decide(returned,'return',{version:page.version},boss,409);
    await decide(returned,'return',{reason:'已寄回上游'});
    assert.equal((await submit(another,[fail(another,'R-FOLD-23')])).rejected,1);
    const orderBefore=await detail(po.id);
    const recheck=randomUUID(), unit=pass(po,'R-FOLD-22',again);
    await decide(dispute,'reinspect',{unit:{...unit,serialNo:'R-OTHER-221'}},boss,400);
    const resolved=await decide(dispute,'reinspect',{unit,reason:'原厂复检通过',version:orderBefore.version,requestKey:recheck});
    assert.equal(resolved.purchaseStatus,'accepting');
    assert.equal((await verify('reinspect',recheck)).unitId,resolved.unitId);
    assert.equal((await decide(dispute,'reinspect',{unit,reason:'原厂复检通过',version:orderBefore.version,requestKey:recheck})).unitId,resolved.unitId);
    const evidence=await photos(dispute);
    assert.deepEqual(evidence.history.map(r=>r.reason),['已联系供货方','原厂复检通过']);
    assert.equal(evidence.inbound[0].fileId,again.fileId);
    assert.equal(evidence.initial[0].fileId,proof.fileId);
    const current=await detail(po.id);
    assert.equal(current.unresolved,0);
    assert.equal(current.lines[0].accepted,2);
    assert.equal(current.lines[0].rejected,1);
    await submit(current,[pass(current,'R-FOLD-24')]);
    assert.equal((await detail(po.id)).status,'completed');
    const issues=await history(po,{kind:'issues'});
    assert.equal(issues.total,2);
    assert.equal(issues.counts.returned,1);
    assert.equal(issues.counts.pass,3);
    assert.ok(issues.list.every(x=>x.reason==='支架折页有裂纹'));
    assert.equal(issues.list[0].unitId,resolved.unitId);

    const {rows:[saved]}=await owner.query("SELECT permissions,visible_fields FROM roles WHERE role_key='warehouse'");
    try {
      await owner.query("UPDATE roles SET permissions='[\"acceptance:do\"]',visible_fields='[]' WHERE role_key='warehouse'");
      const trimmed=await history(po,{},warehouse);
      assert.doesNotMatch(JSON.stringify(trimmed),/unitId|R-FOLD|partialReason|折页|观察|observedModel|reason|imei1|serialNo/);
      assert.equal((await history(po,{keyword:'R-FOLD-22'},warehouse)).total,0);
      assert.equal((await history(po,{keyword:'-22'},warehouse)).total,1);
      assert.doesNotMatch(JSON.stringify(await photos(dispute,warehouse)),/reason|fileId|供货方/);
    } finally {
      await owner.query("UPDATE roles SET visible_fields=$1,permissions=$2 WHERE role_key='warehouse'",[JSON.stringify(saved.visible_fields),JSON.stringify(saved.permissions)]);
    }
  });
  await t.test('竞争签收同一序列号只有一项可占用，封存后迟到的验收不能入账',async()=>{
    const a=await order(1),b=await order(1), requestKey=randomUUID();
    const write=po=>app.inject({method:'POST',url:'/api/v1/purchase-orders/'+po.id+'/acceptance',
      headers:{Authorization:'Bearer '+boss.token},payload:{requestKey:randomUUID(),items:[fail(po,'ONE-STAND-81')],declaredCount:1}});
    assert.equal((await verify('accept',requestKey)).state,'closed');
    await submit(a,[pass(a,'LATE-512')],{requestKey},boss,409);
    const responses=await Promise.all([write(a),write(b)]);
    assert.deepEqual(responses.map(x=>x.statusCode).sort(),[200,409]);
    const count=await owner.query("SELECT count(*)::int n FROM acceptance_items WHERE serial_no='ONE-STAND-81'");
    assert.equal(count.rows[0].n,1);
  });
  await t.test('副卡型号冲突允许记异常，通过或复验时不能无视，退货后释放双卡',async()=>{
    const po=await order(1,'iphone-air');
    const model=await get('/models/iphone-air/form');
    const item={...pass(po,''),modelId:'iphone-air',imei1:code(13),imei2:code(13,'99000512'),templateVersion:model.version};
    await submit(po,[item],{},boss,400);
    const receipt=await submit(po,[{...item,result:'fail',remark:'副卡识别不符'}]);
    const id=receipt.itemIds[0];
    const slots=()=>owner.query('SELECT count(*)::int n FROM unit_identifiers WHERE acceptance_item_id=$1',[id]);
    assert.equal((await slots()).rows[0].n,2);
    await decide(id,'reinspect',{unit:item},boss,400);
    await decide(id,'return');
    assert.equal((await slots()).rows[0].n,0);
  });
  await require('./parcel-batch')(t,{ ...context,order,detail,shipment,verify,post });
  await require('./purchase-handling')(t,{ ...context,order,detail,fail,submit,shipment,verify,post });
  await require('./receiving-page')(t,{ ...context, order, proof, again, detail, pass, submit, history });
};

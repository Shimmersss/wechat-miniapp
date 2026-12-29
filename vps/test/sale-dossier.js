const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const sharp=require('sharp');

module.exports=async function(t,{app,call,owner,session,boss,sales,warehouse,customer,upload,fixturePhone}){
  const finance=await session({role:'finance'});
  const manager=await session({role:'manager'});
  const get=(path,user=boss,status=200)=>call('GET',path,{},user.token,status);
  const post=(path,body,user=boss,status=200)=>call('POST',path,body,user.token,status);
  const supplier=await post('/suppliers',{name:'销售单核对'});
  const m=await post('/models',{category:'accessory',name:'核对耳机',series:'便携',brandLabel:'销售单核对'});
  const form=await get('/models/'+m.id+'/form');
  function add(serialNo='HD-'+randomUUID().slice(0,12).toUpperCase(),retail='195.79') {
    return post('/inbound/units',{
      requestKey:randomUUID(),modelId:m.id,supplierId:supplier.id,templateVersion:form.version,
      attributes:{color:'黑色',grade:'99新'},inspectionConfirmed:true,serialNo,
      cost:'114.50',retail,wholesale:'140',agentBase:'151',
      flags:{showInShop:false,sharePeer:false,shareAgent:false}
    });
  }
  const receipt=async()=>{
    const source=await sharp({create:{width:220,height:160,channels:3,background:'#f3eeed'}}).png().toBuffer();
    return upload(source,'internal',{mediaType:'image',bizType:'sales_receipt'});
  };
  async function sell(count=3) {
    const ids=[];
    for(let i=0;i<count;i++) ids.push((await add()).id);
    const {list}=await post('/sales/candidates',{unitIds:ids});
    const items=list.map(row=>({unitId:row.id,priceVersion:row.priceVersion}));
    return post('/sales-orders',{requestKey:randomUUID(),items,paymentConfirmed:true,payMethod:'微信',
      customer:'核对顾客',phone:fixturePhone,remark:'仅供店内核对'});
  }
  const record=(sale,user=boss,status=200)=>get('/sales-orders/'+sale.id+'/record',user,status);
  const preview=(sale,body,user=boss,status=200)=>post('/sales-orders/'+sale.id+'/refund/preview',body,user,status);
  const submit=(sale,body,user=boss,status=200)=>post('/sales-orders/'+sale.id+'/refund',body,user,status);
  const sign=async(sale,body,user=boss)=>({...body,reason:'核对退款',requestKey:randomUUID(),confirmed:true,
    reviewVersion:(await preview(sale,body,user)).reviewVersion});
  await t.test('整批精确识别、重码与跨单隔离，退款匹配只返回明细号',async()=>{
    const rows=await Promise.all([add('TR-A1'),add('TR-A2')]);
    const codes=[rows[1].id.toUpperCase(),'tr-a1',rows[1].id,'SN-MISSING'];
    const lookup=(codes,actor=boss,status)=>post('/sales/scan',{codes},actor,status);
    const picks=await lookup(codes);
    assert.deepEqual(picks.list.map(r=>r.state),['matched','matched','matched','missing']);
    assert.equal(picks.list[0].unit.id,rows[1].id);
    assert.equal(picks.list[1].unit.serialMasked,'****A1');
    assert.doesNotMatch(JSON.stringify(picks),/TR-A1|serialNo|imei1|cost/);
    await lookup(codes,customer,403);
    await lookup(Array(101).fill('A'),boss,400);
    const order=await post('/sales-orders',{requestKey:randomUUID(),items:[{unitId:rows[0].id,
      priceVersion:picks.list[1].unit.priceVersion}],paymentConfirmed:true,payMethod:'支付宝'});
    assert.equal((await lookup(['TR-A1'])).list[0].state,'unavailable');
    const match=(actor=boss,status)=>post('/sales-orders/'+order.id+'/match',{codes},actor,status);
    const results=await match();
    assert.deepEqual(results.list.map(r=>r.state),['missing','matched','missing','missing']);
    assert.deepEqual(results.list[1],{position:2,state:'matched',itemId:order.items[0].id});
    await match(sales,403);
    const twin=await post('/models',{category:'accessory',name:'另一批耳机',series:'小型',brandLabel:'销售单核对'});
    const different=await get('/models/'+twin.id+'/form');
    await post('/inbound/units',{requestKey:randomUUID(),modelId:twin.id,supplierId:supplier.id,
      templateVersion:different.version,serialNo:'TR-A1',attributes:{color:'黑色',grade:'99新'},inspectionConfirmed:true,
      cost:'1',retail:'4',wholesale:'2',agentBase:'3',flags:{showInShop:false,sharePeer:false,shareAgent:false}});
    assert.deepEqual((await lookup(['tr-a1'])).list[0],{position:1,state:'ambiguous'});
    assert.equal((await match()).list[1].itemId,order.items[0].id);
  });

  await t.test('收款信息、内部备注、代理来源、脱敏串码与凭证读取分开判权',async()=>{
    const sale=await sell(2);
    await record(sale,warehouse,403);
    await record(sale,customer,403);
    const file=await receipt();
    await post('/sales-orders/'+sale.id+'/receipts',{receipts:[{fileId:file.fileId}],reason:'补传收款凭证'});
    const asStaff=await record(sale,sales);
    assert.equal(asStaff.phoneTail,fixturePhone.slice(-4));
    assert.equal(asStaff.receipts.length,1);
    assert.equal(asStaff.receipts[0].fileId,file.fileId);
    assert.equal(asStaff.receipts[0].url,undefined);
    assert.doesNotMatch(JSON.stringify(asStaff),/仅供店内核对|"cost"|"profit"|"imei1"|"serialNo"|"phone":/);
    assert.ok(asStaff.items.every(row=>row.serialMasked.includes('****')));
    const asBoss=await record(sale);
    assert.equal(asBoss.remark,'仅供店内核对');
    assert.equal(asBoss.eligible,2);
    assert.equal(asBoss.remaining,391.58);
    assert.equal(asBoss.profit,162.58);
    const asFinance=await record(sale,finance);
    assert.equal(asFinance.profit,162.58);
    assert.equal(asFinance.remark,undefined);
    const old=await get('/sales-orders/'+sale.id,sales);
    assert.equal(old.remark,undefined);
    assert.equal((await get('/sales-orders/'+sale.id+'/contact',sales)).phone,fixturePhone);
    await get('/sales-orders/'+sale.id+'/contact',customer,403);
    await get('/sales-orders/'+randomUUID()+'/record',sales,404);
    const initial=await owner.query("SELECT visible_fields,permissions FROM roles WHERE role_key='finance'");
    try {
      await owner.query("UPDATE roles SET permissions='[\"stats:view\"]',visible_fields='[]' WHERE role_key='finance'");
      const limited=await record(sale,finance);
      assert.equal(limited.customer,undefined);
      assert.equal(limited.phoneTail,undefined);
      assert.equal(limited.profit,undefined);
      await get('/sales-orders/'+sale.id+'/contact',finance,403);
    } finally {
      const state=initial.rows[0];
      await owner.query("UPDATE roles SET permissions=$1::jsonb,visible_fields=$2::jsonb WHERE role_key='finance'",[JSON.stringify(state.permissions),JSON.stringify(state.visible_fields)]);
    }
  });

  await t.test('并发差价只接受同一版余额一次，退货保留金额、全额差价后零元退货和复检流水均可核对',async()=>{
    const sale=await sell();
    const original=await record(sale);
    const [one,two,three]=original.items.map(row=>row.id);
    const intent={kind:'adjustment',items:[{itemId:two,amount:'5.01'},{itemId:one,amount:'195.79'}]};
    const quote=await preview(sale,intent);
    assert.equal(quote.total,200.80);
    assert.equal(quote.after,386.57);
    assert.deepEqual(quote.items.map(r=>r.itemId),[one,two]);
    await preview(sale,intent,sales,403);
    for (const bad of [{...intent,kind:'other'},{...intent,amount:10},{kind:'return',items:[{itemId:one},{itemId:one.toUpperCase()}]},
      {kind:'return',items:[{itemId:one,price:'1'}]},{kind:'return',items:[{itemId:randomUUID()}]},
      {kind:'return',items:[{itemId:one,amount:196}]},{kind:'adjustment',items:[{itemId:one,amount:0}]}])
      await preview(sale,bad,boss,400);
    const old=await sign(sale,{kind:'return',items:[{itemId:three}]});
    const a=await sign(sale,intent),b=await sign(sale,intent,finance);
    await submit(sale,{...a,confirmed:false},boss,400);
    await submit(sale,{...a,items:[a.items[0]]},boss,409);
    await submit(sale,a,finance,409);
    const requests=[[a,boss],[b,finance]];
    const results=await Promise.all(requests.map(([payload,actor])=>app.inject({
      method:'POST',url:'/api/v1/sales-orders/'+sale.id+'/refund',payload,headers:{authorization:'Bearer '+actor.token}
    })));
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
    const n=results.findIndex(r=>r.statusCode===200);
    const [success,who]=requests[n];
    assert.deepEqual(await submit(sale,success,who),results[n].json().data);
    await submit(sale,old,boss,409);
    const amended=await record(sale);
    assert.equal(amended.refunds.length,1);
    assert.equal(amended.items[0].remaining,0);
    assert.equal(amended.items[0].returnable,true);
    assert.equal(amended.items[1].remaining,190.78);
    assert.equal(amended.refunds[0].lines.length,2);
    const back={kind:'return',items:[{itemId:one},{itemId:two,amount:'90.50'}]};
    const plan=await preview(sale,back);
    assert.equal(plan.retained,100.28);
    assert.equal(plan.items[0].amount,0);
    assert.equal(plan.after,296.07);
    const final=await submit(sale,await sign(sale,back));
    assert.equal(final.amount,90.50);
    const check=await record(sale);
    assert.equal(check.returned,2);
    assert.equal(check.eligible,1);
    assert.equal(check.netAmount,plan.after);
    assert.equal(check.profit,181.57);
    assert.equal(check.refunds.length,2);
    assert.equal(check.refunds[0].lines[1].itemId,two);
    assert.equal(check.items[1].blocked,'returned');
    assert.equal((await record(sale,sales)).refunds[0].reason,undefined);
    await preview(sale,back,boss,409);
    const ledger=await owner.query("SELECT doc_id FROM inventory_ledger WHERE doc_id=$1 AND to_status='recheck'",[final.refundId]);
    assert.equal(ledger.rowCount,2);
    assert.equal((await get('/sales-orders/'+sale.id+'/ticket')).netAmount,check.netAmount);
  });
  await require('./checkout')(t,{app,call,owner,session,boss,manager,sales,warehouse,post,record,add,receipt,fixturePhone});
  await require('./store-journey')(t,{app,call,owner,session,boss,add,fixturePhone});
  await require('./network-flow')(t,{app,call,owner,session,boss,add,fixturePhone});
  await require('./service-progress')(t,{app,call,owner,session,boss,sales,post,add,record,sign,submit,fixturePhone});
  await require('./sale-dossier-page')(t,{app,call,finance,manager,sales,fixturePhone,record,sell,sign,submit,receipt,post});
};

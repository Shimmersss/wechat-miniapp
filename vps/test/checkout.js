const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');

module.exports=async(t,ctx)=>{
  const {app,owner,post,boss,manager,sales,warehouse,record,add,receipt,fixturePhone}=ctx;
  const preview=(payload,role=boss,status)=>post('/sales/checkout',payload,role,status);
  const write=(payload,role=boss,status)=>post('/sales-orders',payload,role,status);
  async function pick(n) {
    const unitIds=(await Promise.all(Array.from({length:n},()=>add()))).map(r=>r.id).sort().reverse();
    const {list}=await post('/sales/candidates',{unitIds});
    return list.map(row=>({unitId:row.id,priceVersion:row.priceVersion}));
  }
  async function sign(body,actor=boss) {
    return {...body,requestKey:randomUUID(),reviewVersion:(await preview(body,actor)).reviewVersion,
      paymentConfirmed:true,confirmed:true};
  }
  await t.test('收银单锁定员工、方式、顺序、凭证及逐台报价，零元改价、同一提交和销售明细可追溯',async()=>{
    const items=await pick(3);
    items[0].price='0';
    items[2].channel='wholesale';
    items[2].price='143.01';
    const {fileId}=await receipt();
    const body={items,payMethod:'现金',customer:'到店客',phone:fixturePhone,remark:'收银核对',receipts:[{fileId}]};
    await preview(body,boss,200);
    const review=await preview(body);
    assert.deepEqual([review.total,review.baseTotal,review.discount,review.surcharge,review.changeCount],
      [338.8,531.58,195.79,3.01,2]);
    assert.deepEqual(review.items.map(row=>row.unitId),items.map(i=>i.unitId));
    assert.doesNotMatch(JSON.stringify(review),/cost|stock|customer|fileId|phone|remark/);
    const order={...await sign(body),priceReason:'确认成交改价与收款'};
    await preview(body,warehouse,403);
    await preview({...body,receipts:[]},sales,403);
    await preview(body,manager,400);
    await preview({...body,total:0},boss,400);
    await preview({...body,items:[items[0],{...items[0],unitId:items[0].unitId.toUpperCase()}]},boss,400);
    await write({...order,paymentConfirmed:false},boss,400);
    await write({...order,priceReason:undefined},boss,400);
    for (const patch of [{payMethod:'银行卡'},{items:items.slice().reverse()},{customer:'另一顾客'},{receipts:[]}]) {
      await write({...order,...patch},boss,409);
    }
    const [one,two]=await Promise.all([write(order),write(order)]);
    assert.deepEqual(one,two);
    assert.deepEqual(Object.keys(one).sort(),['amount','id','no','payMethod','quantity']);
    assert.equal(one.amount,review.total);
    await write({...order,remark:'与原单不同'},boss,409);
    await write(order,manager,409);
    const detail=await record(one);
    assert.deepEqual(detail.items.map(row=>row.unitId),items.map(i=>i.unitId));
    assert.deepEqual(detail.items.map(row=>row.basePrice),[195.79,195.79,140]);
    assert.deepEqual(detail.items.map(row=>row.change),[-195.79,0,3.01]);
    const lines=await owner.query('SELECT position,base_price FROM sales_checkout_lines WHERE order_id=$1 ORDER BY position',[one.id]);
    assert.deepEqual(lines.rows.map(row=>row.position),[1,2,3]);
    const checked=await post('/sales/reconcile',{kind:'sale',requestKey:order.requestKey,reason:'核对原单'});
    assert.equal(checked.orderId,one.id);
    assert.equal(checked.amount,one.amount);
    await preview({...body,items:await pick(1)},boss,400);
  });
  await t.test('两个账号同时反向选机只有一笔成功，换操作员不能复用确认版本，封存编号禁止迟到扣库存',async()=>{
    const body={items:await pick(4),payMethod:'支付宝'};
    const first=await sign(body);
    await write(first,manager,409);
    const other=await sign({...body,items:body.items.slice().reverse()},manager);
    const key=randomUUID();
    const result=await post('/sales/reconcile',{kind:'sale',requestKey:key,reason:'核对未到账'});
    assert.equal(result.state,'closed');
    await write({...first,requestKey:key},boss,409);
    const send=(payload,user)=>app.inject({method:'POST',url:'/api/v1/sales-orders',
      headers:{authorization:'Bearer '+user.token},payload});
    const pair=await Promise.all([send(first,boss),send(other,manager)]);
    assert.deepEqual(pair.map(r=>r.statusCode).sort(),[200,409]);
    const ids=body.items.map(r=>r.unitId);
    const {rows}=await owner.query('SELECT DISTINCT order_id FROM sales_items WHERE unit_id=ANY($1::uuid[])',[ids]);
    assert.equal(rows.length,1);
    assert.equal((await owner.query('SELECT FROM inventory_ledger WHERE to_status=\'sold\' AND unit_id=ANY($1::uuid[])',[ids])).rowCount,4);
  });
  await require('./ticket-page')(t,{...ctx,pick,sign,write});
  await require('./checkout-page')(t,{...ctx,pick,sign,write});
};

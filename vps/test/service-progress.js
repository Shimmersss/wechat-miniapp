const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {openPage,tap} = require('./page-driver');

module.exports = async function serviceProgress(t,{app,call,owner,session,boss,sales,post,add,record,sign,submit,fixturePhone}) {
  const customer = await session(), other = await session();
  const read = (id, actor = customer, status = 200) => call('GET','/shop/requests/'+id,{},actor.token,status);
  const list = (status,extra = {},actor = customer) => call('GET','/shop/requests',{view:'cards',status,...extra},actor.token);
  const open = (t,id,actor = customer) => openPage(t,{app,call,token:actor.token,
    route:(actor === customer?'packages/shop/requests/':'packages/staff/consults/')+(id?'detail':'index'),query:id?{id}:{}});
  async function start(specified) {
    const [one,two] = await Promise.all([add(),add()]);
    const args = {requestKey:randomUUID(),phone:fixturePhone,content:'预约核对售后'};
    if (specified) {
      await owner.query("UPDATE units SET share_flags=share_flags||'{\"showInShop\":true}' WHERE id=$1",[one.id]);
      args.unitId = one.id;
      args.contactVersion = (await call('GET','/shop/units/'+one.id,{},customer.token)).contactVersion;
    }
    const lead = await post('/shop/consults',args,customer);
    const {list:items} = await post('/sales/candidates',{unitIds:[one.id,two.id]});
    const cart = {customerRequestId:lead.id,items:items.map(r=>({unitId:r.id,priceVersion:r.priceVersion})),
      payMethod:'现金',remark:'只供销售查看'};
    const {reviewVersion} = await post('/sales/checkout',cart);
    const sale = await post('/sales-orders',{...cart,reviewVersion,requestKey:randomUUID(),paymentConfirmed:true,confirmed:true});
    const detail = await record(sale);
    const refund = async (kind,unit,amount) => {
      const itemId = detail.items.find(i=>i.unitId===unit.id).id;
      const proof = await sign(sale,{kind,items:[{itemId,...(amount?{amount}:{})}]});
      return submit(sale,{...proof,reason:'店内退款核对'});
    };
    return {id:lead.id,sale,one,two,refund};
  }

  await t.test('意向单只跟踪指定设备，关联交易的其他退款不改变公开进度。两次差价与退货按单据类型汇总',async sub=>{
    const {id,sale,one,two,refund} = await start(true);
    const before = await read(id);
    assert.equal(before.saleProgress.state,'sold');
    assert.equal((await list('sold')).total,1);
    assert.equal((await list('refund')).total,0);
    await refund('return',two);
    assert.deepEqual((await read(id)).saleProgress,before.saleProgress);
    assert.equal((await list('refund')).total,0);
    await refund('adjustment',one,'15.50');
    await refund('adjustment',one,'10.15');
    const after = await read(id);
    assert.equal(after.saleProgress.state,'adjusted');
    assert.equal(after.saleProgress.adjustments,2);
    assert.equal(after.saleProgress.returns,undefined);
    assert.equal(after.updatedAt,before.updatedAt);
    assert.equal(after.version,before.version);
    const d = await open(sub,id);
    assert.equal(d.page.data.detail.label,'已退差价');
    const final = await refund('return',one);
    await d.page.onPullDownRefresh();
    const timeline = d.page.data.detail.timeline;
    assert.equal(d.page.data.detail.label,'已退货');
    assert.equal(timeline[0].label,'已办理退货');
    assert.match(timeline[1].note,/共 2 次/);
    assert.equal(timeline[2].label,'已登记成交');
    const data = await read(id);
    const cards = await list('refund');
    assert.deepEqual(cards.list[0].saleProgress,data.saleProgress);
    assert.equal(data.saleProgress.returns,1);
    assert.deepEqual(Object.keys(data.saleProgress).sort(),['adjustedAt','adjustments','latestAt','returnedAt','returns','soldAt','state']);
    const raw = JSON.stringify([data,cards,d.page.data.detail]);
    for (const key of [sale.id,final.refundId,two.id,'店内退款核对','只供销售查看','operatorId','salesOrderId','cost','remark','payMethod'])
      assert.equal(raw.includes(key),false,key);
    assert.equal((await list('refund',{},other)).total,0);
    await read(id,other,404);
    const staff = await open(sub,id,sales);
    assert.equal(staff.page.data.detail.salesOrderId,sale.id);
    assert.equal(staff.page.data.detail.label,'已退货');
    assert.equal(staff.page.data.detail.canStartSale,false);
    assert.equal(JSON.stringify(staff.page.data.detail.timeline).includes(sale.id),false);
    staff.page.onOrder();
    assert.equal(staff.navigation.pop(),'/packages/staff/sales/detail?id='+sale.id);
  });

  await t.test('到店选机按整单区分部分和全部退货，筛选按最近相关退款排序，员工和顾客均不展示加购清单',async sub=>{
    const {id,one,two,refund} = await start(false);
    await refund('return',two);
    const d = await open(sub);
    const status = d.page.data.states.findIndex(s=>s.value==='refund');
    assert.ok(status>0);
    await d.page.onStatus(tap({},status));
    const row = d.page.data.list[0];
    assert.equal(row.id,id);
    assert.equal(row.label,'部分退货');
    assert.match(row.lastSale,/退款登记/);
    assert.equal(row.unit,undefined);
    const result = await call('GET','/customer-requests',{view:'cards',status:'refund',keyword:id},boss.token);
    assert.equal(result.total,1);
    assert.equal(result.list[0].saleProgress.state,'partial_return');
    await refund('return',one);
    const data = await read(id);
    assert.equal(data.saleProgress.state,'returned');
    assert.equal(data.saleProgress.returns,2);
    assert.equal(data.unit,null);
    assert.equal((await list('refund',{page:1,pageSize:1})).list[0].id,id);
    const second = await list('refund',{page:2,pageSize:1});
    assert.equal(second.total,2);
    assert.notEqual(second.list[0].id,id);
    assert.doesNotMatch(JSON.stringify(data),/itemId|operator|salesOrderId|adjustments|refundId/);
    await call('GET','/shop/requests',{status:'refund'},customer.token,400);
  });
};

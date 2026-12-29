const {test}=require('node:test');
const assert=require('node:assert/strict');
const {line,revalidate,previousTotal,applyReview,intent}=require('../../miniprogram/packages/staff/pos/cart');

const a={id:'first-unit',retail:320,wholesale:200,priceVersion:2};
const b={id:'second-unit',retail:100,priceVersion:4};
const snapshot={items:[a,b].map(({id})=>({id,channel:'retail'})),total:420};

test('旧合计只用于同一渠道、设备和顺序，不从逐台金额推算',()=>{
  const lines=[line(a),line(b)];
  assert.equal(previousTotal(snapshot,lines),420);
  assert.equal(previousTotal({...snapshot,total:0},lines),0);
  for (const last of [null,{}, {...snapshot,total:null},{...snapshot,items:[snapshot.items[0]]}])
    assert.equal(previousTotal(last,lines),null);
  assert.equal(previousTotal(snapshot,lines.slice().reverse()),null);
  assert.equal(previousTotal(snapshot,[line(a,{channel:'wholesale'}),line(b)]),null);
  assert.equal(previousTotal(snapshot,[line(a),line({...b,id:'other-unit'})]),null);
  const fromWholesale=line({...a,wholesale:null},{channel:'wholesale',priceVersion:2,quoted:200,price:'175'});
  assert.equal(fromWholesale.channel,'retail');
  assert.equal(fromWholesale.previousPrice,null);
  assert.equal(fromWholesale.price,'');
});

test('新旧合计相等也逐台标出变价，零元可核对，旧报价和档案不进入成交意图',()=>{
  const original=[{...line(a),quoted:320},{...line(b),quoted:100}];
  const {cart}=revalidate(original,[
    {...b,retail:0,priceVersion:5,cost:99},
    {...a,retail:420,priceVersion:3,internalNote:'入库档案'}
  ]);
  const review={reviewVersion:'new-review',total:420,items:cart.map(u=>({
    unitId:u.id,price:u.retail,basePrice:u.retail,channel:u.channel,priceVersion:u.priceVersion,changed:false
  }))};
  const checked=applyReview(cart,review);
  assert.equal(checked.quote.repriced,2);
  assert.deepEqual(checked.cart.map(u=>[u.previousPrice,u.quoted]),[[320,420],[100,0]]);
  const payload=intent({...checked,payIndex:0,payMethods:['现金'],customer:'',phone:'',remark:'',receipts:[]});
  assert.deepEqual(payload.items,[
    {unitId:a.id,channel:'retail',priceVersion:3},
    {unitId:b.id,channel:'retail',priceVersion:5}
  ]);
  assert.throws(()=>applyReview(cart,{...review,items:review.items.slice().reverse()}),/报价单/);
  assert.equal(line({...b,priceVersion:6},checked.cart[1]).previousPrice,0);
});

test('已不可售的意向主机需要保留，不能把它算进可移除的补选清单',()=>{
  const {availability}=require('../../miniprogram/packages/staff/pos/cart');
  const cart=[{id:'first',unavailable:true},{id:'second',unavailable:true},{id:'held'}];
  assert.deepEqual(availability(cart,'first',true),{blockedCount:2,removableCount:1,onlyBlocked:true});
  assert.deepEqual(availability([],'first',true),{blockedCount:0,removableCount:0,onlyBlocked:false});
});

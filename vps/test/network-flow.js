const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');
const routes = require('../../miniprogram/constants/routes');

// 只由微信宿主发出连接事件。业务调用由真实控制器发起，使用原测试实例和事务。
async function connect(d) {
  const net = d.load('utils/network');
  let listener, online = true;
  d.wx.onNetworkStatusChange = fn => { assert.ok(!listener); listener = fn; };
  d.wx.getNetworkType = o => o.success({ networkType:online?'wifi':'none' });
  await net.start();
  return async value => {
    online = value;
    listener({ isConnected:value, networkType:value?'wifi':'none' });
    await d.idle();
  };
}

async function confirm(d,action) {
  const result = action();
  await d.idle();
  d.confirm();
  await result;
  await d.idle();
}

module.exports = async function networkFlow(t,{app,call,owner,session,boss,add,fixturePhone}) {
  const open = (sub,actor,key,query={}) => openPage(sub,{app,token:actor.token,route:routes[key].slice(1),query});
  const writes = (d,end) => d.requests.filter(r=>r.method==='POST' && r.url.endsWith(end)).length;
  const patch = (id,meta) => call('PATCH','/units/'+id+'/share-flags',meta,boss.token);
  const unit = await add('RECOVER-CART','381.90');
  await patch(unit.id,{showInShop:true});
  let saleId;
  await t.test('联网只重读可见的预约，不重放提交，设备变价或下架时保留输入并按新状态提示',async sub=>{
    const buyer=await session();
    const product=await open(sub,buyer,'PRODUCT',{id:unit.id});
    const online=await connect(product);
    assert.equal(product.page.data.unit.price,381.90);
    product.page.onAppointment();
    const booking=await product.follow(routes.CONSULT.slice(1));
    const p=booking.page;
    p.onInput(tap({field:'name'},'到店试用'));
    p.onInput(tap({field:'phone'},fixturePhone));
    p.onDate(tap({date:p.data.options.minDate}));
    p.onSlot(tap({index:0}));
    const draft=structuredClone(p.data.form);
    const before=booking.requests.length;
    await online(false);
    await p.onSubmit();
    assert.equal(booking.requests.length,before);
    assert.ok(p.data.offline && product.page.data.offline);
    assert.equal(p.data.pending,null);
    const {list}=await call('POST','/sales/candidates',{unitIds:[unit.id]},boss.token);
    await call('PATCH','/units/'+unit.id+'/price',{retail:'389.00',priceVersion:list[0].priceVersion,reason:'门店调整报价'},boss.token);
    await online(true);
    await online(true);
    assert.equal(p.data.unit.price,389);
    assert.ok(p.data.changed);
    assert.deepEqual(p.data.form,draft);
    assert.equal(product.page.data.unit.price,381.90);
    assert.ok(booking.requests.slice(before).every(r=>r.method==='GET'));
    assert.equal(booking.requests.slice(before).filter(r=>r.url.endsWith(unit.id)).length,1);
    // 换价确认框内再次离线。恢复时表单仍锁定，关闭旧确认框后必须读到第二次调价。
    const bookingAttempt=p.onSubmit();
    await booking.idle();
    assert.equal(booking.modals.length,1);
    await online(false);
    const current=await call('POST','/sales/candidates',{unitIds:[unit.id]},boss.token);
    await call('PATCH','/units/'+unit.id+'/price',{retail:'397.05',priceVersion:current.list[0].priceVersion,reason:'复核报价'},boss.token);
    await online(true);
    assert.equal(p.data.unit.price,389);
    booking.confirm();
    await bookingAttempt;
    await booking.idle();
    assert.equal(p.data.unit.price,397.05);
    assert.ok(p.data.changed && !p.data.saving);
    assert.deepEqual(p.data.form,draft);
    assert.equal(booking.requests.slice(before).filter(r=>r.url.endsWith(unit.id)).length,2);
    await online(false);
    await patch(unit.id,{showInShop:false});
    await online(true);
    assert.equal(p.data.unit,null);
    assert.ok(p.data.problem);
    assert.deepEqual(p.data.form,draft);
    await p.onSubmit();
    assert.ok(booking.requests.slice(before).every(r=>r.method==='GET'));
  });

  await t.test('收款弹窗跨断网失效，已收款但回执丢失时联网只查身份，手动核对后仍只有一张销售单',async sub=>{
    const d=await open(sub,boss,'POS',{unitId:unit.id}),p=d.page;
    const online=await connect(d);
    assert.equal(p.data.total,397.05);
    p.onToPay();
    p.onPayChange(tap({index:2}));
    p.onInput(tap({field:'remark'},'示例备注'));
    const checkout=p.onCheckout();
    await d.idle();
    assert.equal(d.modals.length,1);
    await online(false);
    assert.equal(p.data.quote,null);
    assert.equal(p.data.total,null);
    const before=d.requests.length;
    await p.onCheckout();
    assert.equal(d.requests.length,before);
    await online(true);
    d.confirm();
    await checkout;
    assert.ok(d.requests.slice(before).every(r=>r.method==='GET'));
    assert.equal(writes(d,'/sales-orders'),0);
    assert.equal(p.data.pending,null);
    assert.equal(p.data.cart[0].id,unit.id);
    assert.equal(p.data.payIndex,2);
    assert.equal(p.data.remark,'示例备注');
    await p.onCheckout();
    assert.equal(d.modals.length,0);
    assert.equal(p.data.total,397.05);
    const request=d.wx.request;
    d.wx.request=o=>request(o.url.endsWith('/sales-orders') && o.method==='POST'?{...o,success:res=>{
      assert.equal(res.statusCode,200);
      saleId=res.data.data.id;
      o.fail({errMsg:'request:fail timeout'});
    }}:o);
    await confirm(d,()=>p.onCheckout());
    assert.equal(p.data.pending?.kind,'sale');
    assert.equal(writes(d,'/sales-orders'),1);
    const n=d.requests.length;
    await online(false);
    await p.onReconcile();
    assert.equal(d.requests.length,n);
    await online(true);
    assert.deepEqual(d.requests.slice(n).map(r=>r.url),['/api/v1/auth/me']);
    assert.equal(p.data.pending?.kind,'sale');
    await confirm(d,()=>p.onReconcile());
    assert.equal(p.data.order.id,saleId);
    assert.equal(p.data.order.amount,397.05);
    assert.equal(writes(d,'/sales-orders'),1);
    assert.equal((await owner.query('SELECT count(*)::int n FROM sales_items WHERE unit_id=$1',[unit.id])).rows[0].n,1);
  });

  await t.test('退款确认时断开，保留选择但作废预览。服务端完成后再次掉线也不能重复退款',async sub=>{
    const d=await open(sub,boss,'SALES_DETAIL',{id:saleId}),p=d.page;
    const online=await connect(d);
    p.onRefund();
    await p.onReviewRefund();
    assert.equal(p.data.preview?.total,397.05);
    const saving=p.onSubmitRefund();
    await d.idle();
    await online(false);
    d.confirm();
    await saving;
    assert.ok(p.data.stale);
    assert.equal(p.data.preview,null);
    assert.equal(p.data.editor.picked,1);
    assert.equal(p.data.pending,null);
    const n=d.requests.length;
    await online(true);
    assert.ok(d.requests.slice(n).every(r=>r.method==='GET'));
    assert.equal(p.data.stale,false);
    assert.equal(p.data.editor.picked,1);
    assert.equal(writes(d,'/refund'),0);
    await p.onReviewRefund();
    const request=d.wx.request;
    d.wx.request=o=>request(o.url.endsWith('/refund') && o.method==='POST'?{...o,success:res=>{
      assert.equal(res.statusCode,200);
      o.fail({errMsg:'request:fail timeout'});
    }}:o);
    await confirm(d,()=>p.onSubmitRefund());
    assert.equal(p.data.pending?.kind,'refund');
    const at=d.requests.length;
    await online(false);
    await online(true);
    assert.deepEqual(d.requests.slice(at).map(r=>r.url),['/api/v1/auth/me']);
    await confirm(d,()=>p.onReconcile());
    assert.equal(p.data.detail.netAmount,0);
    assert.equal(writes(d,'/refund'),1);
    assert.equal((await owner.query('SELECT count(*)::int n FROM sales_refunds WHERE order_id=$1',[saleId])).rows[0].n,1);
  });

  await t.test('断网后调岗，联网先复核权限，不读取旧工作台。先前的身份核验响应不能覆盖新角色',async sub=>{
    const operator=await session({role:'manager'});
    const d=await open(sub,operator,'DASHBOARD'),p=d.page;
    const online=await connect(d),req=d.wx.request;
    let reply;
    d.wx.request=o=>req(o.url.endsWith('/auth/me')?{...o,success:r=>{ reply=()=>o.success(r); }}:o);
    const delayed=d.load('utils/auth').verifySession(true);
    await d.idle();
    await online(false);
    d.wx.request=req;
    await owner.query("UPDATE staff SET role_key='sales' WHERE user_id=$1",[operator.user.id]);
    const before=d.requests.length;
    await online(true);
    assert.ok(p.data.accessBlocked);
    assert.deepEqual(d.requests.slice(before).map(r=>r.url),['/api/v1/auth/me']);
    reply();
    assert.equal(await delayed,null);
    assert.equal(d.load('utils/auth').getCachedUser()?.role,'sales');
    assert.equal(p.data.user,null);
  });
};

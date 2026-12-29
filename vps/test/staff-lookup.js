const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { openPage, tap } = require('./page-driver');
const { encodeTicket } = require('../../miniprogram/packages/staff/sales/ticket-code');
const { encodeDeviceLabel } = require('../../miniprogram/utils/device-label-code');

module.exports = async function(t,{app,call,owner,session,boss,warehouse,sales,customer,today,fixturePhone}) {
  const path='/staff/dashboard/lookup', route='packages/staff/lookup/index';
  const post=(url,data,actor=boss,status=200)=>call('POST',url,data,actor.token,status);
  const read=(value,actor=boss,options={},status=200)=>post(path,{value,...options},actor,status);
  const first=async(sql,values)=>(await owner.query(sql,values)).rows[0];
  const open=(sub,actor,config={})=>openPage(sub,{app,route,token:actor.token,...config});
  const from=await session({role:'engineer'}), to=await session({role:'engineer'});
  const manager=await session({role:'manager'}), finance=await session({role:'finance'});
  const purchaser=await session({role:'purchaser'});
  const tag='SF'+randomUUID().replace(/-/g,'').slice(0,14).toUpperCase();
  const supplier=await post('/suppliers',{name:'到店查单供应方'});
  const devices=[];
  for(const name of ['查单充电器','查单耳机']) {
    const model=await post('/models',{category:'accessory',name,series:'到店检查',brandLabel:'查单'});
    const form=await call('GET','/models/'+model.id+'/form',{},boss.token);
    const row=await post('/inbound/units',{
      modelId:model.id,supplierId:supplier.id,serialNo:tag,templateVersion:form.version,
      attributes:{color:'白色',grade:'99新'},cost:'51.07',retail:'81',wholesale:'65',agentBase:'68',
      inspectionConfirmed:true,internalNote:'仅供门店查看',flags:{showInShop:false,shareAgent:false,sharePeer:false},
      requestKey:randomUUID()
    });
    devices.push({id:row.id,modelId:model.id});
  }
  const order=carrier=>post('/purchase-orders',{supplierId:supplier.id,expectedAt:today,freight:'0',requestKey:randomUUID(),
    lines:[{modelId:devices[0].modelId,quantity:2,unitCost:'41',attributes:{}}],
    shipment:{carrier,trackingNo:tag}});
  const po=await order('SF'), other=await order('JD');
  const long=await post('/purchase-orders/'+po.id+'/shipments',{carrier:'JD',trackingNo:'JD'+tag.slice(2)});
  const no=(await first('SELECT no FROM purchase_orders WHERE id=$1',[po.id])).no;
  const repairItem={kind:'external',phone:fixturePhone,model:'小平板',identifier:'RP-'+tag};
  const {intakeVersion}=await post('/repair-orders/intake',repairItem);
  const work=await post('/repair-orders',{...repairItem,view:'work',intakeVersion,customer:'门店客户',
    fault:'听筒异常',engineerId:from.user.id,requestKey:randomUUID()});
  const repair=(await first('SELECT no FROM repair_orders WHERE id=$1',[work.id])).no;
  const unit=devices[1].id;
  const {list}=await post('/sales/candidates',{unitIds:[unit]});
  const sale=await post('/sales-orders',{paymentConfirmed:true,payMethod:'微信',customer:'门店客户',
    phone:fixturePhone,remark:'仅供门店查看',requestKey:randomUUID(),items:[{unitId:unit,priceVersion:list[0].priceVersion}]});
  const ticket=(await first('SELECT no FROM sales_orders WHERE id=$1',[sale.id])).no;
  const loan=await first("SELECT o.no,o.id FROM loan_orders o JOIN loan_states s ON s.order_id=o.id WHERE s.status<>'voided' LIMIT 1");
  const clean=data=>{
    const json=JSON.stringify(data);
    for(const word of [fixturePhone,'仅供门店查看','门店客户','听筒异常','到店查单供应方',tag]) assert.ok(!json.includes(word));
    assert.doesNotMatch(json,/"(supplierId|customer|internalNote|note|remarks?|phone|imei1|imei2|serialNo|fullImei|trackingNo|amount|cost|profit|retail|price|wholesale|agentBase|identifier|fault|engineerId|sellerId|ownerId)":/);
  };

  await t.test('查单只允许在职员工，同一输入可能对应两个型号和两家承运商，数量和翻页均限本岗位',async()=>{
    await read(tag,customer,{},403);
    await call('POST',path,{value:tag},undefined,401);
    for(const [actor,total] of [[boss,4],[manager,4],[warehouse,4],[purchaser,4],[sales,2],[finance,2],[from,2]]) {
      const all=await read(tag.toLowerCase(),actor);
      clean(all);
      assert.equal(all.total,total);
      assert.equal(all.counts.unit,2);
      assert.equal(all.counts.shipment,total===4?2:undefined);
      assert.equal(new Set(all.list.map(x=>x.id)).size,total);
      assert.ok(all.list.filter(x=>x.kind==='unit').every(x=>x.serialMasked.includes('*')));
      const one=await read(tag,actor,{pageSize:2}), two=await read(tag,actor,{pageSize:2,page:2});
      assert.deepEqual(one.list.concat(two.list),all.list);
      assert.equal(two.total,total);
    }
    const matches=await read(tag,warehouse,{kind:'shipment'});
    assert.equal(matches.total,2);
    assert.deepEqual(new Set(matches.list.map(x=>x.purchaseId)),new Set([po.id,other.id]));
    assert.deepEqual(new Set(matches.list.map(x=>x.carrier)),new Set(['SF','JD']));
    assert.equal((await read(tag,sales,{kind:'shipment'})).total,0);
    assert.equal((await read(tag.slice(-8),boss,{mode:'tail'})).counts.shipment,undefined);
    assert.equal((await read(no.toLowerCase(),warehouse)).list[0].id,po.id);
    assert.equal((await read(no,sales)).total,0);
    assert.equal((await read(loan.no,warehouse)).list[0].id,loan.id);
    assert.equal((await read(loan.no,sales)).total,0);
    assert.equal((await read(ticket,warehouse)).total,0);
    for(const actor of [sales,finance,manager]) {
      const a=await read(ticket,actor,{mode:'ticket'});
      clean(a);
      assert.equal(a.list[0].id,sale.id);
      assert.equal(a.list[0].status,'paid');
      assert.ok((await read(ticket.slice(-8),actor,{mode:'tail'})).list.some(x=>x.id===sale.id));
      assert.equal((await read(ticket.slice(-8),actor)).total,0);
    }
    for(const id of devices.map(i=>i.id)){
      assert.equal((await read(id,sales,{mode:'label'})).list[0].id,id);
      assert.ok((await read(id.slice(-8),sales,{mode:'tail'})).list.some(x=>x.id===id));
    }
    for(const input of [{value:tag,actor:boss.user.id},{value:tag,user:boss.user},{value:tag,kind:'staff'},
      {value:tag,mode:'label'},{value:tag,mode:'ticket'},{value:tag,mode:'toString'},{value:tag,pageSize:21},
      {value:'....'},{value:'ABC123%a'},{value:'a'.repeat(41)},{value:987654321},{mode:'tail',value:'12345'},
      {mode:'tail',value:fixturePhone},{value:'SF123456\nJD654321'}]) await post(path,input,boss,400);
  });

  await t.test('查单与原工单遵守相同的指派范围，陈旧或伪造的授权不能扩大结果',async()=>{
    for (const actor of [from,manager,finance]) {
      const result=await read(repair,actor);
      assert.equal(result.list[0].id,work.id);
      clean(result);
    }
    for(const actor of [sales,to,warehouse]) assert.equal((await read(repair,actor)).total,0);
    const user=await call('GET','/auth/me',{},to.token);
    const direct=async u=>(await first('SELECT api_staff_lookup($1,$2) data',[u,{
      value:repair,kind:'all',mode:'exact',page:1,pageSize:10
    }])).data;
    assert.equal((await direct({...user,permissions:[...user.permissions,'repair:assign','repair:cash']})).total,0);
    await assert.rejects(direct({...user,role:'boss'}),{code:'P0403'});
    await assert.rejects(direct({...user,permissions:['dashboard:view']}),{code:'P0403'});
    const detail=await call('GET','/repair-orders/'+work.id,{view:'record'},boss.token);
    await call('PUT','/repair-orders/'+work.id,{view:'work',version:detail.version,engineerId:to.user.id,
      requestKey:randomUUID(),reason:'交接维修'},boss.token);
    assert.equal((await read(repair,from)).total,0);
    assert.equal((await read(repair,to)).list[0].id,work.id);
  });

  await t.test('快捷扫码只在唯一匹配时直达。返回刷新、明确选中包裹，原始条码不进导航和存储',async sub=>{
    let code=encodeTicket(ticket);
    const d=await open(sub,boss,{route:'packages/staff/dashboard/index',platform:{
      scanCode(opts){assert.equal(opts.onlyFromCamera,true);opts.success({result:code});}
    }});
    d.page.onLookup(tap({scan:'1'}));
    d.page.onLookup(tap({scan:'1'}));
    const q=await d.follow(route), p=q.page;
    const s=await q.follow('packages/staff/sales/detail');
    assert.equal(s.page.data.detail.id,sale.id);
    assert.ok(!JSON.stringify(p.data).includes(code));
    s.page.$back();
    await d.follow(route);
    assert.equal(p.data.list[0].id,sale.id);
    assert.equal(q.navigation.length,3);
    code=encodeDeviceLabel(unit);
    await p.onScan();
    const u=await q.follow('packages/staff/inventory/detail');
    assert.equal(u.page.data.detail.id,unit);
    u.page.$back();
    await q.follow(route);
    assert.equal(p.data.list[0].status,'已售');
    code=tag;
    const before=d.navigation.length;
    await p.onScan();
    assert.equal(d.navigation.length,before);
    assert.equal(p.data.list.length,4);
    await p.onFilter(tap({kind:'shipment'}));
    assert.equal(p.data.list.length,2);
    assert.equal(p.data.kind,'shipment');
    const row=p.data.list.find(x=>x.id===po.shipment.id);
    p.onOpen(tap({key:'unregistered'}));
    assert.equal(d.navigation.length,before);
    p.onOpen(tap({key:row.key}));
    const a=await q.follow('packages/staff/purchase/detail');
    assert.equal(a.page.data.detail.id,po.id);
    assert.equal(a.page.data.tab,'shipments');
    assert.equal(a.page.data.shipmentId,row.id);
    assert.equal(a.page.data.detail.shipments[0].id,row.id);
    assert.ok(a.page.data.detail.shipments.some(x=>x.id===long.id));
    a.page.$back();
    await q.follow(route);
    const handles=JSON.stringify([d.navigation,[...d.storage],d.requests]);
    for(const value of [encodeTicket(ticket),encodeDeviceLabel(unit),tag,ticket]) assert.ok(!handles.includes(value));
    assert.ok(d.requests.every(req=>req.method==='GET'||req.url==='/api/v1'+path));
    assert.equal((await first('SELECT status FROM shipments WHERE id=$1',[row.id])).status,'in_transit');
  });

  await t.test('逐页加载重号，读完最后一页停止。扫码打断旧请求，取消不沿用自动跳转意图',async sub=>{
    const d=await open(sub,boss),p=d.page,request=d.wx.request;
    d.wx.request=o=>request(o.url.endsWith(path)?{...o,data:{...o.data,pageSize:1}}:o);
    p.onType(tap({},tag));
    await p.onSearch();
    assert.equal(p.data.list.length,1);
    await Promise.all([p.onMore(),p.onReachBottom()]);
    assert.equal(p.data.page,2);
    await p.onMore();
    await p.onMore();
    const n=d.requests.length;
    await p.onReachBottom();
    assert.equal(d.requests.length,n);
    assert.equal(p.data.more,false);
    assert.equal(new Set(p.data.list.map(x=>x.key)).size,4);
    await p.onFilter(tap({kind:'unit'}));
    assert.equal(p.data.page,1);
    assert.equal(p.data.total,2);
    p.onHide();
    assert.equal(p.data.list.length,0);
    await p.onShow();
    assert.equal(p.data.kind,'unit');
    assert.equal(p.data.total,2);

    let pending,camera;
    d.wx.scanCode=o=>o.success({result:encodeTicket(ticket)});
    d.wx.request=o=>request(o.url.endsWith(path)?{...o,success:data=>{ pending=()=>o.success(data); }}:o);
    const old=p.onScan();
    await d.idle();
    assert.ok(pending);
    d.wx.request=request;
    d.wx.scanCode=o=>{camera=o;};
    const next=p.onScan();
    p.onClear();
    p.onType(tap({},tag));
    assert.equal(p.data.input,'');
    camera.fail({errMsg:'scanCode:fail cancel'});
    await next;
    pending();
    await old;
    assert.equal(p.data.list[0].id,sale.id);
    assert.equal(d.navigation.length,0);
    for(const result of ['',null,12345]){
      const empty=p.onScan();
      p.onHide();
      camera.success({result});
      await empty;
      await p.onShow();
      assert.ok(p.data.issue);
      assert.equal(p.data.scanning,false);
      assert.equal(p.data.list.length,0);
      assert.equal(p.lookup,null);
    }
    const denied=p.onScan();
    p.onHide();
    camera.fail({errMsg:'scanCode:fail auth deny'});
    await denied;
    await p.onShow();
    assert.match(p.data.issue,/相机权限/);
    assert.equal(d.navigation.length,0);
  });

  await t.test('查单支持隐藏时扫码回传、取消、无效输入、旧请求迟到、断线重试、跳转失败和权限收回',async sub=>{
    const d=await open(sub,boss),p=d.page;
    const input=value=>p.onType(tap({},value));
    const request=d.wx.request;
    const late=[];
    d.wx.request=o=>request(o.url.endsWith(path)?{...o,success:data=>late.push(()=>o.success(data))}:o);
    input(tag);
    const first=p.onSearch();
    await d.idle();
    input(ticket);
    const second=p.onSearch();
    await d.idle();
    assert.equal(late.length,2);
    late[1](); await second;
    late[0](); await first;
    assert.equal(p.data.total,1);
    assert.equal(p.data.list[0].id,sale.id);
    d.wx.request=request;
    d.wx.scanCode=o=>o.fail({errMsg:'scanCode:fail cancel'});
    await p.onScan();
    assert.equal(p.data.issue,'');
    assert.equal(p.data.list.length,1);
    d.wx.scanCode=o=>o.success({result:'https://example.invalid/12345678'});
    const calls=d.requests.length;
    await p.onScan();
    assert.ok(p.data.issue);
    assert.equal(d.requests.length,calls);
    assert.equal(p.data.list.length,0);
    let camera;
    d.wx.scanCode=o=>{camera=o;};
    const scanning=p.onScan();
    p.onHide();
    camera.success({result:encodeDeviceLabel(unit)});
    await scanning;
    assert.equal(d.navigation.length,0);
    await p.onShow();
    await d.idle();
    const u=await d.follow('packages/staff/inventory/detail');
    assert.equal(u.page.data.detail.id,unit);
    u.page.$back();
    await d.follow(route);
    d.wx.navigateTo=o=>o.fail({errMsg:'interrupted'});
    p.onOpen(tap({key:p.data.list[0].key}));
    assert.match(d.toasts.at(-1),/重试/);
    assert.equal(p.jumping,false);
    d.wx.request=o=>o.url.endsWith(path)?o.fail({errMsg:'timeout'}):request(o);
    p.onMode(tap({mode:'tail'}));input(no.slice(-8));
    await p.onSearch();
    assert.ok(p.data.error);
    assert.equal(p.data.list.length,0);
    d.wx.request=request;
    await p.onRetry();
    assert.ok(p.data.list.some(r=>r.id===po.id));
    assert.equal(p.data.input,'');
    const user=p.data.user, nav=d.navigation.length;
    const action=p.onScan();
    d.load('utils/auth').saveSession({user:{...user,permissions:[]},token:boss.token});
    camera.success({result:tag});
    await action;
    assert.equal(p.data.accessBlocked,true);
    assert.equal(d.navigation.length,nav);
    const guest=await open(sub,customer,{query:{scan:'1'}});
    assert.ok(guest.page.data.accessBlocked);
    assert.equal(guest.requests.length,0);
  });
};

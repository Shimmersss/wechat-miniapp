const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { openPage,tap } = require('./page-driver');

module.exports = async function workspaceFlow(t, { app,call,owner,boss,session,sales,warehouse,customer,today }) {
  const get = (path,q={},actor=boss,status=200)=>call('GET',path,q,actor.token,status);
  const post = (path,data,actor=boss)=>call('POST',path,data,actor.token);
  const work = (view='work',actor=boss)=>get('/staff/dashboard',{view},actor);
  const levels = (q={},actor=boss,status)=>get('/models/levels',q,actor,status);
  const manager=await session({role:'manager'});
  const engineer=await session({role:'engineer'});
  const operator=await session({role:'purchaser'});
  const model=await post('/models',{category:'accessory',name:'补货用便携支架',series:'便携',brandLabel:'库存提醒'});
  const supplier=await post('/suppliers',{name:'补货测试仓'});
  const form=await get('/models/'+model.id+'/form');
  const path='/models/'+model.id+'/level';
  const current=async(actor=boss)=>(await levels({bucket:'all',modelId:model.id},actor)).list[0];
  const save=(data,actor=boss,status=200)=>call('PUT',path,data,actor.token,status);
  const reason='设置补货提醒';
  const edits=()=>owner.query("SELECT id,before_data,after_data FROM audit_logs WHERE action='设置型号补货提醒' AND object_id=$1 ORDER BY id",[model.id]);
  const createOrder=quantity=>post('/purchase-orders',{
    supplierId:supplier.id,freight:'0',expectedAt:today,lines:[{modelId:model.id,quantity,unitCost:'31.75',attributes:{}}],
    requestKey:randomUUID(),shipment:{carrier:'JD',trackingNo:'JD'+randomUUID().replace(/-/g,'').slice(0,16)}
  });
  const open=(test,route,actor=boss,query={},platform={})=>openPage(test,{app,token:actor.token,route:'packages/staff/'+route,query,platform});
  const edit=async(d,action,yes=true)=>{
    const task=action();
    await d.idle();
    const dialog=d.confirm(yes);
    await task;
    await d.idle();
    return dialog;
  };
  await t.test('最低量默认关闭，目录筛选与角色边界，订单和价格不会在补货接口泄露',async()=>{
    const item=await current();
    assert.equal(item.minimum,0);
    assert.equal(item.available,0);
    assert.equal((await levels()).total,0);
    assert.equal((await levels({bucket:'all',keyword:'库存提醒 便携支架'})).list[0].id,model.id);
    assert.equal((await levels({keyword:'库存提醒'})).total,0);
    assert.match(item.version,/^[a-f0-9]{64}$/);
    const initial={minimum:6,reason,version:item.version};
    for(const actor of [sales,warehouse,operator,manager]) {
      const visible=await current(actor);
      assert.equal(visible.version,undefined);
      assert.doesNotMatch(JSON.stringify(visible),/price|cost|profit|supplier|unitCost|phone/i);
      await save(initial,actor,403);
    }
    await levels({},customer,403);
    await get('/staff/dashboard',{view:'todos'},customer,403);
    for(const q of [{view:'money'},{view:'work',date:today},{view:'todos',role:'boss'}])await get('/staff/dashboard',q,boss,400);
    for(const q of [{page:0},{pageSize:41},{bucket:'other'},{actor:'test'},{modelId:' '}])await levels(q,boss,400);
    for(const patch of [{minimum:-1},{minimum:1.8},{minimum:'10000'},{minimum:null},{minimum:false},
      {reason:''},{version:'broken'},{available:21},{cost:'1'},{modelId:model.id}]) await save({...initial,...patch},boss,400);
    assert.equal((await edits()).rowCount,0);
    const {rows:[privs]}=await owner.query(`SELECT has_function_privilege('anon','api_staff_workspace(jsonb,text)','execute') workspace,
      has_function_privilege('authenticated','api_stock_levels(jsonb,jsonb)','execute') levels,
      has_function_privilege('anon','api_set_stock_level(text,jsonb,jsonb,text)','execute') change,
      has_table_privilege('authenticated','model_stock_targets','select') config`);
    assert.ok(Object.values(privs).every(value=>value===false));
  });

  await t.test('两个客户端用同一版本保存只有一次生效，停用再启用不能复用历史版本，审计显示阈值前后差异',async()=>{
    const {version}=await current();
    const write=minimum=>app.inject({url:'/api/v1'+path,method:'PUT',headers:{authorization:'Bearer '+boss.token},payload:{minimum,version,reason}});
    const parallel=await Promise.all([write(8),write(9)]);
    assert.deepEqual(parallel.map(x=>x.statusCode).sort(),[200,409]);
    const changed=await current();
    const journal=await edits();
    assert.equal(journal.rowCount,1);
    assert.equal(journal.rows[0].before_data.minimum,0);
    assert.equal(journal.rows[0].after_data.minimum,changed.minimum);
    const audited=await get('/audit-logs/'+journal.rows[0].id);
    assert.equal(audited.before.minimum,0);
    assert.equal(audited.after.minimum,changed.minimum);
    const same=await save({version:changed.version,minimum:changed.minimum,reason});
    assert.equal(same.version,changed.version);
    assert.equal((await edits()).rowCount,1);
    const off=await save({version:changed.version,minimum:0,reason:'关闭补货提醒'});
    assert.notEqual(off.version,version);
    assert.equal((await levels({bucket:'watch'})).total,0);
    await save({version,minimum:7,reason},boss,409);
    await save({version:off.version,minimum:9,reason});
    assert.equal((await levels({bucket:'empty'})).total,1);
  });

  await t.test('在库和采购余量独立，采购待到与到货数量跳转到相同清单，底栏与工作台共享处理范围',async()=>{
    for(let k=0;k<2;k++) await post('/inbound/units',{
      requestKey:randomUUID(),modelId:model.id,supplierId:supplier.id,templateVersion:form.version,
      attributes:{color:k?'蓝色':'黑色',grade:'99新'},inspectionConfirmed:true,
      serialNo:'QA-'+randomUUID().slice(0,10),cost:'31.75',retail:'90',wholesale:'48',agentBase:'52',
      flags:{showInShop:false,sharePeer:false,shareAgent:false}
    });
    const first=await createOrder(4);
    const row=await current();
    assert.deepEqual([row.available,row.incoming,row.minimum,row.shortage,row.uncovered],[2,4,9,7,3]);
    const seller=await current(sales);
    assert.equal(seller.incoming,undefined);
    assert.equal(seller.uncovered,undefined);
    assert.equal(seller.shortage,7);
    const start=await work();
    assert.ok(start.counts.purchaseToday>0);
    await post('/shipments/'+first.shipment.id+'/receive',{reason:'确认已签收'},warehouse);
    assert.equal((await current()).incoming,4);
    const expected=(await get('/purchase-orders',{view:'cards',bucket:'inspection',pageSize:100})).list
      .reduce((n,item)=>n+item.remaining,0);
    const after=await work();
    assert.equal(after.counts.acceptance,start.counts.acceptance+4);
    assert.equal(after.counts.purchaseToday,start.counts.purchaseToday-1);
    assert.equal(after.counts.acceptance,expected);
    assert.equal(after.inventory.pendingAcceptance,expected);
    assert.equal(after.counts.lowStock,(await levels()).total);
    const old=await get('/staff/dashboard');
    assert.equal(after.sales.amount,old.sales.amount);
    assert.equal(after.sales.orders,old.sales.orders);
    assert.equal(after.sales.qty,old.sales.qty);
    assert.equal(after.visits.uv,old.visits.uv);
    for(const actor of [boss,sales,warehouse,engineer,operator,manager]){
      const [desk,badge]=await Promise.all([work('work',actor),work('todos',actor)]);
      assert.deepEqual(Object.keys(badge).sort(),['asOf','counts','day']);
      assert.equal(badge.day,desk.day);
      for(const [k,n] of Object.entries(badge.counts))assert.equal(desk.counts[k],n);
      if ([warehouse,operator,engineer].includes(actor)) assert.equal(desk.sales,undefined);
      if ([sales,warehouse,engineer].includes(actor))assert.equal(desk.inventory.stockCost,undefined);
      if (actor===sales) assert.equal(desk.counts.acceptance,undefined);
      if (actor===engineer)assert.equal(desk.counts.repairActive,0);
    }
  });

  await t.test('工作台与补货、库存和采购单使用真实页面栈，入单时重新读取未到数量，只带型号与仍需采购的数量',async sub=>{
    const d=await open(sub,'dashboard/index');
    const p=d.page;
    assert.equal(p.data.stats.counts.lowStock,1);
    assert.equal(p.data.badges.levels,'1');
    p.onToggleMore();
    p.onToolSearch(tap({},'退款'));
    assert.equal(p.data.groups[0].items[0].key,'sales');
    p.onToolSearch(tap({},'补货'));
    assert.equal(p.data.groups[0].items[0].key,'levels');
    p.onChooseTool(tap({key:'levels'}));
    const list=await d.follow('packages/staff/inventory/levels');
    const row=list.page.data.list[0];
    assert.equal(row.id,model.id);
    assert.equal(row.uncovered,3);
    list.page.onStock(tap({id:row.id}));
    const stock=await d.follow('packages/staff/inventory/list');
    assert.equal(stock.page.data.total,2);
    assert.equal(stock.page.data.filter.model.id,model.id);
    stock.page.$back();
    await d.follow('packages/staff/inventory/levels');
    await createOrder(1);
    list.page.onPurchase(tap({id:model.id}));
    const form=await d.follow('packages/staff/purchase/edit');
    assert.equal(form.page.data.line.modelName,row.name);
    assert.equal(form.page.data.line.quantity,'2');
    assert.equal(form.page.data.line.unitCost,'');
    assert.equal(form.page.data.supplier,null);
    assert.equal(d.requests.filter(x=>x.method==='POST'&&x.url.endsWith('/purchase-orders')).length,0);
  });

  await t.test('工作台的到货、库龄与访客入口沿用计数条件，跨工具提醒去重，库管搜索不会出现收银和供应商',async sub=>{
    const d=await open(sub,'dashboard/index');
    const p=d.page;
    const todos=d.load('utils/dashboard-todos');
    const tools=d.load('packages/staff/dashboard/tools');
    const visible=tools.groups(p.tools).flatMap(x=>x.items.map(i=>i.key));
    assert.deepEqual([...visible].sort(),[...p.tools.map(i=>i.key)].sort());
    const sample=todos.fromCounts({agentOrders:4,agentOverlap:3,customerRequests:5,repairActive:5,
      repairOverdue:2,recheck:6,loanOverlap:1,loanRecheck:3,loanOverdue:1,ageing:15,visitToday:2});
    assert.equal(todos.total(sample),20);
    assert.equal(tools.toolBadges(sample).agentOrders,'4');
    assert.equal(tools.toolBadges(sample).loans,'4');
    assert.equal(tools.toolBadges(sample).repair,'5');
    const targets=p.data.todos;
    const verification=targets.find(x=>x.key==='acceptance');
    p.onNavigate(tap({url:verification.url}));
    const inspection=await d.follow('packages/staff/purchase/list');
    assert.equal(inspection.page.data.filter,'inspection');
    assert.equal(inspection.page.data.summary.remainingQty,verification.count);
    const expected=inspection.page.data.total;
    while (inspection.page.data.more) {
      const previous=inspection.page.data.list.length;
      await inspection.page.onReachBottom();
      assert.ok(inspection.page.data.list.length>previous,inspection.page.data.error);
    }
    assert.equal(inspection.page.data.list.length,expected);
    assert.equal(new Set(inspection.page.data.list.map(o=>o.id)).size,expected);
    assert.equal(inspection.page.data.list.reduce((sum,o)=>sum+o.remaining,0),verification.count);
    inspection.page.$back();
    await d.follow('packages/staff/dashboard/index');
    p.onNavigate(tap({url:sample.find(x=>x.key==='ageing').url}));
    const stock=await d.follow('packages/staff/inventory/list');
    assert.equal(stock.page.data.activeFilter,'in_stock');
    assert.equal(stock.page.data.filter.ageingOver,'31');
    assert.equal(stock.page.data.total,p.data.stats.counts.ageing);
    stock.page.$back();
    await d.follow('packages/staff/dashboard/index');
    p.onVisits();
    const visits=await d.follow('packages/staff/stats/index');
    assert.equal(visits.page.data.section,'visits');
    for (const [actor,focus,destination] of [[engineer,'repairActive','repair/board'],[operator,'acceptance','purchase/list']]) {
      const workbench=await open(sub,'dashboard/index',actor);
      const data=workbench.page.data;
      assert.equal(data.focus.key,focus);
      assert.equal(data.stats.sales,undefined);
      for (const cell of data.focus.cells) {
        assert.ok(Number.isInteger(data.stats.counts[cell.key]));
        assert.ok(!data.agenda.some(row=>row.key===cell.key));
      }
      workbench.page.onNavigate(tap({url:data.focus.url}));
      const target=await workbench.follow('packages/staff/'+destination);
      if (actor===operator) assert.equal(target.page.data.filter,'inspection');
      else assert.equal(target.page.data.total,data.stats.counts[focus]);
    }
    const w=await open(sub,'dashboard/index',warehouse);
    assert.equal(w.page.data.stockFocus,true);
    for (const search of ['退款','供应商']) {
      w.page.onToolSearch(tap({},search));
      assert.equal(w.page.data.groups.length,0);
    }
    w.page.onToolSearch(tap({},'盘点'));
    assert.equal(w.page.data.groups[0].items[0].key,'stocktake');
  });

  await t.test('同一会话复用工作台快照，底栏先读只取数量，业务更新后丢弃在途旧响应，隐藏期间停止轮询',async sub=>{
    const d=await open(sub,'inventory/list',warehouse);
    const requests=[], request=d.wx.request;
    let pause,release;
    d.wx.request=options=>{
      if (!options.url.endsWith('/staff/dashboard')) return request(options);
      requests.push(options.data.view);
      if (pause) {
        pause=false;
        return request({...options,success:result=>{release=()=>options.success(result);}});
      }
      return request(options);
    };
    const tab=d.mount('#staff','components/staff-tabbar/index',{active:'inventory'});
    const api=d.load('api/index').dashboard;
    await Promise.all([tab.refreshTodos(),tab.refreshTodos()]);
    await d.idle();
    assert.deepEqual(requests,['todos']);
    assert.ok(tab.data.todoCount>0);
    await Promise.all([api.overview(),api.todos(),api.overview()]);
    assert.deepEqual(requests,['todos','work']);
    const events=d.load('utils/events');
    events.emit('business:changed');
    pause=true;
    const pending=tab.refreshTodos();
    await d.idle();
    events.emit('business:changed');
    release();
    await pending;
    await d.idle();
    assert.deepEqual(requests,['todos','work','todos','todos']);
    const full=await api.overview();
    const todos=d.load('utils/dashboard-todos');
    assert.equal(tab.data.todoCount,todos.total(todos.fromCounts(full.counts)));
    tab.pauseTodos();
    events.emit('business:changed');
    await tab.refreshTodos();
    assert.equal(requests.length,5);
  });

  await t.test('提醒设置可取消，遇到版本冲突保留输入，重新读取后才允许确认，丢回执只读当前值',async sub=>{
    const d=await open(sub,'inventory/levels'),p=d.page;
    p.onEdit(tap({id:model.id}));
    p.onInput(tap({},'13'));
    await edit(d,()=>p.onSave(),false);
    const changed=()=>d.requests.filter(x=>x.method==='PUT');
    assert.equal(changed().length,0);
    await save({minimum:10,reason,version:p.data.editor.version});
    await edit(d,()=>p.onSave());
    assert.equal(p.data.review,true);
    await p.onSave();
    assert.equal(changed().length,1);
    await p.onReadLatest();
    assert.equal(p.data.minimum,'13');
    assert.equal(p.data.editor.minimum,10);
    const request=d.wx.request;
    let discard=true;
    d.wx.request=options=>{
      if (options.method==='PUT' && discard) {
        discard=false;
        return request({...options,success:()=>options.fail({errMsg:'request:fail timeout'})});
      }
      return request(options);
    };
    await edit(d,()=>p.onSave());
    assert.equal(p.data.review,true);
    assert.equal((await current()).minimum,13);
    await p.onReadLatest();
    assert.equal(p.data.editor,null);
    assert.equal(changed().length,2);
    assert.equal(p.data.list[0].minimum,13);
    p.onEdit(tap({id:model.id}));
    await edit(d,()=>p.onDisable());
    assert.equal(p.data.list.length,0);
    assert.equal((await work()).counts.lowStock,0);
  });
  await require('./guide-page')(t,{app,boss,session,sales,warehouse,operator,manager,engineer,customer});
};

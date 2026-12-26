const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');
const { openPage,tap }=require('./page-driver');

module.exports=async function auditPage(t,{app,call,owner,boss,manager,add,actor,device}) {
  const open=(test,name,query={},role=boss,privacy=false)=>openPage(test,{
    app,call,token:role.token,route:'packages/staff/audit/'+name,query,privacy
  });
  const requestId=randomUUID();
  const records=[];
  for(let i=0;i<27;i++) records.unshift(await add({request:requestId,before:{retail:i},after:{retail:i+1},reason:'确认修改设备价格'}));
  await t.test('指定批次、日历和人员筛选，返回保留已翻阅位置，慢搜索不会覆盖较新结果',async test=>{
    const d=await open(test,'index',{requestId});
    const p=d.page;
    assert.equal(p.data.total,27,p.data.error);
    assert.equal(p.data.rows.length,24);
    assert.equal(p.data.rows[0].start,true);
    await p.onReachBottom();
    assert.deepEqual(p.data.rows.map(x=>x.id),records);
    assert.equal(p.data.rows[24].start,false);
    assert.equal(p.data.next,'');
    p.onOpen(tap({id:records[25]}));
    assert.ok(d.navigation.at(-1).endsWith('audit/detail?id='+records[25]));
    p.onHide();
    await p.onShow();
    assert.equal(p.data.rows.length,27);
    p.onFilters();
    p.onPreset(tap({key:'yesterday'}));
    p.onClose();
    assert.equal(p.data.filters.from,'');
    p.onFilters();
    p.onSelector(tap({key:'actorId'}));
    p.onTerm(tap({},actor.slice(-6)));
    assert.ok(p.data.choiceList.some(x=>x.id===actor));
    p.onSelect(tap({id:actor}));
    p.onDate(tap({key:'from'},'2026-03-01'));
    p.onDate(tap({key:'to'},'2026-02-28'));
    await p.onApply();
    assert.ok(p.data.draftError);
    p.onPreset(tap({key:'today'}));
    p.onSelector(tap({key:'action'}));
    p.onTerm(tap({},'库存价格'));
    assert.ok(p.data.choiceList.some(i=>i.id==='修改库存价格'));
    p.onSelect(tap({id:'修改库存价格'}));
    await p.onApply();
    assert.equal(p.data.tags.length,4);
    assert.equal(p.data.total,27,p.data.error);
    await p.onRemove(tap({key:'dates'}));
    assert.equal(p.data.tags.length,3);
    const req=d.wx.request;
    let hold;
    d.wx.request=opts=>{
      if (!hold && opts.url.endsWith('/audit-logs')) hold=()=>req(opts);
      else req(opts);
    };
    const old=p.onGroup(tap({key:'sales'}));
    await d.idle();
    assert.ok(hold);
    p.onKeyword(tap({},requestId));
    await p.onGroup(tap({key:'stock'}));
    hold();
    await old;
    assert.equal(p.data.total,27,p.data.error);
    await p.onReset();
    assert.ok(p.data.total>27);
    assert.equal(p.data.tags.length,0);
  });

  await t.test('从对照到设备、操作者、同批请求，金额为零、隐藏后清空和权限差异',async test=>{
    const d=await open(test,'detail',{id:records.at(-1)},manager,true);
    const p=d.page;
    assert.equal(p.data.record?.related,27,p.data.error);
    assert.equal(p.data.privacy,true);
    assert.ok(!('before' in p.data.record));
    assert.equal(p.data.changes[0].prev,0);
    assert.equal(p.data.changes[0].next,1);
    assert.equal(p.data.changes[0].cash,true);
    p.togglePrivacy();
    assert.equal(p.data.privacy,false);
    p.onDocument();
    assert.ok(d.navigation.at(-1).endsWith('inventory/detail?id='+device.id));
    p.onRecords(tap({key:'actorId'}));
    assert.ok(d.navigation.at(-1).endsWith('audit/index?actorId='+actor));
    p.onRecords(tap({key:'requestId'}));
    assert.ok(d.navigation.at(-1).endsWith('audit/index?requestId='+requestId));
    p.onCopy(tap({key:'requestId'}));
    assert.equal(d.copied.at(-1),requestId);
    p.onHide();
    assert.equal(p.data.changes.length,0);
    assert.equal(p.data.record,null);
    const role=await add({action:'调整角色权限与字段可见性',object:'sales',before:{permissions:['sales:create','share:do'],visibleFields:['wholesalePrice']},
      after:{permissions:['sales:create','stocktake:do'],visibleFields:['wholesalePrice','cost']}});
    const view=await open(test,'detail',{id:role});
    assert.deepEqual(view.page.data.policy.map(x=>x.text),['盘点','分享商品','成本价']);
    view.page.onDocument();
    assert.ok(view.navigation.at(-1).endsWith('staff/roles?role=sales'));
  });

  await t.test('审计主键大于 JS 安全整数时保留原号，拒绝不存在的明细',async test=>{
    const id='9007199254740993';
    await owner.query("INSERT INTO audit_logs(id,action,object_id,request_id) OVERRIDING SYSTEM VALUE VALUES($1,'修改库存价格',$2,$3)",[id,device.id,randomUUID()]);
    const d=await open(test,'index',{objectId:device.id});
    assert.equal(d.page.data.rows[0].id,id);
    assert.equal(d.page.data.anchor,id);
    const detail=await open(test,'detail',{id});
    assert.equal(detail.page.data.record.id,id);
    const missing=await open(test,'detail',{id:'9007199254740992'});
    assert.ok(missing.page.data.error);
    assert.equal(missing.page.data.record,null);
  });
};

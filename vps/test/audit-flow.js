const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');

module.exports=async function auditFlow(t,ctx) {
  const { owner,call,session,boss,customer,sales,fixturePhone }=ctx;
  const manager=await session({role:'manager'});
  const log=(suffix='',params={},user=boss,status=200)=>call('GET','/audit-logs'+suffix,params,user.token,status);
  const detail=(id,...args)=>log('/'+id,{},...args);
  const page=(data={},...args)=>log('',{view:'journal',...data},...args);
  const who=async account=>(await owner.query('SELECT id FROM staff WHERE user_id=$1',[account.user.id])).rows[0].id;
  const actor=await who(manager);
  const { rows:[device] }=await owner.query("SELECT id FROM units WHERE status='in_stock' LIMIT 1");
  const add=async ({before,after,request=randomUUID(),object=device.id,action='修改库存价格',reason='',at,user=manager}={})=>
    (await owner.query(`INSERT INTO audit_logs(actor_id,action,object_id,request_id,before_data,after_data,reason,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,coalesce($8::timestamptz,now())) RETURNING id::text`,
      [user.user.id,action,object,request,before,after,reason,at])).rows[0].id;
  await t.test('操作日志的独立鉴权、界限检查和北京时间闭开区间',async()=>{
    await page({},sales,403);
    await log('/filters',{},customer,403);
    await detail('1',customer,403);
    for(const id of ['0','-1','01','1.0','9223372036854775808']) await detail(id,boss,400);
    await detail('9223372036854775807',boss,404);
    for(const data of [{from:'2027-02-29'},{from:'2027-03-01',to:'2027-02-28'},{pageSize:51},
      {page:2},{cursor:'2'},{area:'trial'},{keyword:' '},{id:'1'},{actorId:'invalid'}]) await page(data,boss,400);
    const request=randomUUID();
    for(const at of ['2028-02-28T15:59:59Z','2028-02-28T16:00:00Z','2028-02-29T15:59:59Z','2028-02-29T16:00:00Z']) await add({at,request});
    const match=await page({requestId:request,from:'2028-02-29',to:'2028-02-29'});
    assert.equal(match.total,2);
    assert.equal(match.list[0].related,4);
    assert.ok(match.list.every(r=>r.area==='stock' && r.document?.id===device.id));
  });
  await t.test('同请求追溯、无快照的卡片、固定上界与精确翻页、人员变更后保留当时资料',async()=>{
    const request=randomUUID();
    const ids=[];
    for (let i=0;i<8;i++) ids.unshift(await add({request,after:{retail:1229+i},reason:'变更依据'}));
    const filters={pageSize:3,actorId:actor,objectId:device.id,keyword:request.slice(-12),requestId:request,area:'stock'};
    const first=await page(filters);
    assert.equal(first.total,8);
    assert.equal(first.anchor,ids[0]);
    assert.equal(first.next,ids[2]);
    for(const row of first.list) {
      assert.equal(row.related,8);
      for(const key of ['before','after','reason','ip']) assert.equal(key in row,false);
    }
    await add({request});
    const second=await page({...filters,anchor:first.anchor,cursor:first.next,page:2});
    const end=await page({...filters,anchor:first.anchor,cursor:second.next,page:3});
    assert.equal(second.total,8);
    assert.equal(end.next,'');
    assert.deepEqual([...first.list,...second.list,...end.list].map(r=>r.id),ids);
    assert.equal((await page(filters)).total,9);
    assert.equal((await page({...filters,keyword:'%'})).total,0);
    const {actors,actions}=await log('/filters');
    assert.ok(actors.some(item=>item.id===actor));
    assert.ok(!actors.some(item=>item.id===manager.user.id));
    assert.ok(actions.includes('修改库存价格'));
    await owner.query("UPDATE staff SET name='已改岗员工',role_key='sales' WHERE id=$1",[actor]);
    const record=await detail(ids[0]);
    assert.equal(record.actorName,first.list[0].actorName);
    assert.equal(record.actorRole,'店长');
    assert.equal(record.actorSource,'recorded');
    assert.equal(record.after.retail,1236);
    assert.equal(record.reason,'变更依据');
    assert.equal((await page({...filters,keyword:record.actorName})).total,9);
    await owner.query("UPDATE staff SET role_key='manager' WHERE id=$1",[actor]);
  });
  await t.test('白名单分别核对成本、毛利、渠道、员工与联系方式，自定义字段、原编号和原始凭据不进入快照',async()=>{
    const request=randomUUID(),serial='PRIVATE-SERIAL-NEVER-RELEASE';
    const raw={userId:customer.user.id,phone:fixturePhone,serialNo:serial,imeiAndSerial:{serialNo:serial},
      fields:[{label:serial}],attributes:{nested:{key:serial}},internalNoteAttributes:{nested:serial},
      proof:{key:serial},internalNote:'内勤记录',cost:101.01,profit:12.38,agentBase:115.26,wholesale:118,retail:129};
    const id=await add({before:raw,after:{...raw,retail:123},reason:'核对 '+fixturePhone,request});
    const bossLog=await detail(id);
    assert.equal(bossLog.before.cost,101.01);
    assert.equal(bossLog.before.profit,12.38);
    const managerLog=await detail(id,manager);
    assert.equal(managerLog.after.cost,undefined);
    assert.equal(managerLog.before.profit,undefined);
    assert.equal(managerLog.after.agentBase,115.26);
    const restricted=await session({role:'engineer'});
    await owner.query("UPDATE roles SET permissions=permissions||'[\"audit:view\"]'::jsonb WHERE role_key='engineer'");
    try {
      const row=await detail(id,restricted);
      assert.deepEqual(row.before,{retail:129});
      assert.equal(row.restricted,true);
      assert.equal(row.reason,'');
      const legacy=await log('',{objectId:device.id},restricted);
      assert.deepEqual(legacy.list.find(x=>x.id===id).before,{retail:129});
      const staff=await add({action:'绑定员工微信',object:actor,after:{userId:manager.user.id,wechatBound:true}});
      const staffDetail=await detail(staff,restricted);
      assert.equal(staffDetail.document,null);
      const shareId=randomUUID().slice(0,16);
      const share=await add({action:'生成商品分享',object:shareId,after:{shareId,unitIds:[device.id]}});
      const link=await detail(share);
      assert.ok(link.objectId.startsWith('share-'));
      assert.equal((await page({objectId:link.objectId})).total,1);
      const data=JSON.stringify([legacy,bossLog,row,managerLog,staffDetail,link,await detail(staff)]);
      for(const key of [serial,fixturePhone,manager.user.id,customer.user.id,shareId]) assert.equal(data.includes(key),false);
    } finally {
      await owner.query("UPDATE roles SET permissions=permissions-'audit:view' WHERE role_key='engineer'");
    }
  });
  await t.test('完整业务单号按业务范围查阅，单号与对象筛选取交集，中文动作别名可检索',async()=>{
    for (const [table,action] of [['sales_orders','销售收款出库'],['purchase_orders','创建采购单'],['loan_orders','借还:create'],['repair_orders','创建维修单']]) {
      const {rows:[item]}=await owner.query('SELECT o.no,o.id FROM '+table+' o JOIN audit_logs a ON a.object_id=o.id::text WHERE a.action=$1 ORDER BY a.id DESC LIMIT 1',[action]);
      assert.ok(item);
      const query={keyword:item.no.toUpperCase()};
      const data=await page(query);
      assert.ok(data.total>0,item.no);
      assert.ok(data.list.every(row=>row.objectId===item.id));
      assert.equal((await page({...query,objectId:randomUUID()})).total,0);
    }
    const dead=(await owner.query("SELECT no FROM loan_orders o JOIN loan_states s ON s.order_id=o.id WHERE s.status='voided' LIMIT 1")).rows[0];
    const history=await page({keyword:dead.no});
    assert.ok(history.total>0);
    assert.ok(history.list.every(row=>row.document===null));
    const result=await page({keyword:'登记维修收支'});
    assert.ok(result.total>0);
    assert.equal(result.list[0].action,'维修处理:payment');
    assert.equal(result.list[0].title,'登记维修收支');
  });
  await require('./audit-page')(t,{ ...ctx,add,actor,device,manager });
};

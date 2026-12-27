const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');
const {mergeLabelTemplate}=require('../../miniprogram/packages/staff/inventory/label-template-config');

module.exports=async function labels(t,{app,call,owner,boss,session,sales,customer,warehouse}) {
  const second=await session({role:'manager'});
  await owner.query("UPDATE staff SET role_key='boss' WHERE user_id=$1",[second.user.id]);
  const {rows}=await owner.query("SELECT id,imei1 FROM units WHERE status='in_stock' ORDER BY imei1 IS NULL,id LIMIT 51");
  const ids=rows.slice(0,50).reverse().map(row=>row.id);
  const one=[rows[0].id];
  const read=(actor=boss)=>call('GET','/label-template',{layout:2},actor.token);
  const history=(suffix='',actor=boss,status=200)=>call('GET','/label-template/history'+suffix,{},actor.token,status);
  const sheet=(unitIds,actor=boss,status=200)=>call('POST','/units/labels/preview',{unitIds},actor.token,status);
  const print=(data,actor=boss,status=200)=>call('POST','/units/labels/export',data,actor.token,status);
  const preview=(data,actor=boss,status=200)=>call('POST','/label-template/preview',data,actor.token,status);
  const publish=(data,actor=boss,status=200)=>call('PUT','/label-template',data,actor.token,status);
  const sign=async(data,actor=boss)=>({...data,confirmed:true,requestKey:randomUUID(),reviewVersion:(await preview(data,actor)).reviewVersion});
  const signPrint=async(unitIds,actor=boss,dpi=203)=>({unitIds,dpi,requestKey:randomUUID(),confirmed:true,reason:'导出设备标签',
    reviewVersion:(await sheet(unitIds,actor)).reviewVersion});
  const check=(body,operation='print',actor=boss,status=200)=>call('POST',
    operation==='print'?'/units/labels/reconcile':'/label-template/reconcile',
    {requestKey:body.requestKey,operation},actor.token,status);
  const count=async()=>Number((await owner.query("SELECT count(*) FROM audit_logs WHERE action='导出设备标签'")).rows[0].count);
  const template=price=>mergeLabelTemplate({price,priceLabel:price==='retail'?'零售':'批发'});
  const legacy=await call('GET','/label-template',{},boss.token);
  await t.test('标签一批最多 50 台，顺序和字段按账号核对，拒绝重复、夹带价格、跨账号回执和失效价格',async()=>{
    assert.equal(ids.length,50);
    assert.ok(rows[0].imei1);
    const before=await count();
    for (const list of [[],[ids[0],ids[0].toUpperCase()],['bad'],rows.map(v=>v.id)]) await sheet(list,boss,400);
    await sheet([randomUUID()],boss,404);
    await sheet(ids,sales,403);
    await sheet(ids,customer,403);
    const viewed=await sheet(ids);
    assert.deepEqual(viewed.labels.map(x=>x.unitId),ids);
    assert.equal(viewed.labels.at(-1).imei1,rows[0].imei1);
    assert.equal(viewed.version,(await read()).version);
    assert.match(viewed.day,/^\d{4}-\d\d-\d\d$/);
    const limited=await sheet(one,warehouse);
    assert.equal(limited.labels[0].wholesale,undefined);
    assert.equal(limited.labels[0].cost,undefined);
    assert.notEqual(limited.reviewVersion,(await sheet(one)).reviewVersion);
    const batch=await signPrint(ids,boss,300);
    await print(batch,warehouse,409);
    await print({...batch,unitIds:ids.slice().reverse()},boss,409);
    for (const patch of [{confirmed:false},{reason:''},{dpi:201},{retail:1},{view:'test'}])
      await print({...batch,...patch},boss,400);
    assert.equal(await count(),before);
    const cancel={...batch,requestKey:randomUUID()};
    assert.equal((await check(cancel)).state,'closed');
    await print(cancel,boss,409);
    const results=await Promise.all([print(batch),print(batch)]);
    assert.deepEqual(results[0],results[1]);
    assert.deepEqual(results[0].plan,viewed);
    assert.equal((await check(batch)).state,'committed');
    assert.equal((await check(batch,'print',second)).state,'closed');
    await check(batch,'label',boss,409);
    await print({...batch,dpi:203},boss,409);
    assert.equal(await count(),before+50);
    const persisted=(await owner.query('SELECT receipt FROM label_commands WHERE request_key=$1 AND actor=$2',[batch.requestKey,boss.user.id])).rows[0];
    assert.doesNotMatch(JSON.stringify(persisted),/price|imei|wholesale|storage|attributes|config|labels|retail/i);
    const logs=await owner.query(`SELECT object_id,reason,request_id,after_data FROM audit_logs
      WHERE action='导出设备标签' AND after_data->>'dpi'='300' ORDER BY (after_data->>'position')::int`);
    assert.equal(new Set(logs.rows.map(x=>x.request_id)).size,1);
    assert.deepEqual(logs.rows.map(x=>x.object_id),ids);
    assert.ok(logs.rows.every(row=>row.reason==='导出设备标签' && row.after_data.total===50));
    const stale=await signPrint(one);
    await owner.query('UPDATE units SET retail=retail+1 WHERE id=$1',one);
    await print(stale,boss,409);
    const old=await check(batch);
    assert.equal(old.outdated,true);
    assert.equal(old.plan,undefined);
    assert.equal(await count(),before+50);
  });
  await t.test('原打印请求丢回执后重新核对权限、有效期，禁止领取旧串码或按旧模板导出',async()=>{
    const form=await read();
    await publish(await sign({version:form.version,config:template('retail')}));
    const job=await signPrint(one,warehouse);
    const original=await print(job,warehouse);
    assert.ok(original.plan.labels[0].imei1);
    const prior=await owner.query("SELECT visible_fields FROM roles WHERE role_key='warehouse'");
    try {
      await owner.query("UPDATE roles SET visible_fields='[]' WHERE role_key='warehouse'");
      const result=await check(job,'print',warehouse);
      assert.equal(result.outdated,true);
      assert.equal(result.plan,undefined);
      const visible=await sheet(one,warehouse);
      assert.equal(visible.labels[0].imei1,undefined);
      assert.equal(visible.labels[0].serialNo,undefined);
      assert.ok(visible.labels[0].imeiMasked.includes('*'));
    } finally {
      await owner.query("UPDATE roles SET visible_fields=$1::jsonb WHERE role_key='warehouse'",[JSON.stringify(prior.rows[0].visible_fields)]);
    }
    await owner.query(`UPDATE label_commands SET receipt=jsonb_set(receipt,'{validUntil}',to_jsonb(now()-interval '1 minute')) WHERE request_key=$1`,[job.requestKey]);
    const expired=await check(job,'print',warehouse);
    assert.equal(expired.plan,undefined);
    assert.equal(expired.outdated,true);
    const stale=await signPrint(one);
    const next=await read();
    await publish(await sign({version:next.version,config:template('wholesale')}));
    await print(stale,boss,409);
    await print(await signPrint(one,warehouse),warehouse,403);
    const legacyRead=await call('GET','/label-template',{},boss.token);
    assert.deepEqual(legacyRead.config,legacy.config);
  });
  await t.test('样式预览、历史与老板权限，异地同时发布只接受一版，撤回草稿不改变当前配置',async()=>{
    const before=await read();
    const data={version:before.version,config:template('retail')};
    await preview(data,warehouse,403);
    await history('',warehouse,403);
    await history('/1',sales,403);
    await preview({...data,config:{...data.config,rows:[{type:'divider'}]}},boss,400);
    const a=await sign(data);
    const b=await sign({...data,config:{...data.config,fontSize:'small'}},second);
    await publish({...a,config:{...a.config,fontSize:'large'}},boss,409);
    await publish({...a,confirmed:false},boss,400);
    const closed={...a,requestKey:randomUUID()};
    assert.equal((await check(closed,'label')).state,'closed');
    await publish(closed,boss,409);
    const send=(payload,user)=>app.inject({method:'PUT',url:'/api/v1/label-template',payload,headers:{authorization:'Bearer '+user.token}});
    const replies=await Promise.all([send(a,boss),send(b,second)]);
    assert.deepEqual(replies.map(r=>r.statusCode).sort(),[200,409]);
    const [ok,person]=replies[0].statusCode===200?[a,boss]:[b,second];
    const live=await read();
    assert.equal((await check(ok,'label',person)).version,live.version);
    assert.equal((await publish(ok,person)).version,live.version);
    assert.equal(live.version,before.version+1);
    const current=await history();
    assert.equal(current.list[0].version,live.version);
    assert.equal(current.list[0].count,live.config.rows.length);
    assert.equal(current.list[0].barcode,true);
    const row=await history('/'+before.version);
    assert.deepEqual(row.config,before.config);
    await preview({config:row.config,version:live.version});
    assert.deepEqual(live,await read());
  });
  await require('./label-page')(t,{app,call,boss:second,warehouse,owner,ids,read,count,sign,publish});
};

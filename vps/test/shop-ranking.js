const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');

module.exports=async function ranking(t,{app,owner,session,call,boss,second,sales,customer}) {
  const peer=await session();
  await owner.query("UPDATE users SET role='peer' WHERE id=$1",[peer.user.id]);
  const lot=randomUUID();
  const {rows}=await owner.query(`
    INSERT INTO units(model_id,status,condition_type,cost,retail,wholesale,agent_base,serial_no,no_serial_reason,lot_id,
      inbound_operator_id,template_snapshot,attributes,share_flags,internal_note,created_at)
    SELECT 'iphone-air','in_stock','used',425,5000-i,2000+i,3300,
      CASE WHEN i>2 THEN 'SORT-EXAMPLE-'||i END,CASE WHEN i<=2 THEN '无序列号批次' END,CASE WHEN i<=2 THEN $1::uuid END,
      (SELECT inbound_operator_id FROM units LIMIT 1),
      '{"fields":[{"key":"storage","visibility":["peer","customer"]},{"key":"color","visibility":["customer"]},
                  {"key":"grade","visibility":["internal"]}]}',
      '{"storage":"排序验证","color":"仅零售可见","grade":"内部等级"}',
      jsonb_build_object('showInShop',i<>3 AND i<>6,'sharePeer',i<>4 AND i<>6),
      '编排测试内部备注',now()+i*interval '1 second'
    FROM generate_series(1,27) i RETURNING id,serial_no`,[lot]);
  const id=i=>rows[i-1].id;
  const body=(config,unitIds,version)=>({config,unitIds,version});
  const read=(suffix='',actor=boss,status=200)=>call('GET','/shop-sort'+suffix,{},actor.token,status);
  const choose=(unitIds,actor=boss,status=200)=>call('POST','/shop-sort/selection',{unitIds},actor.token,status);
  const preview=(data,actor=boss,status=200)=>call('POST','/shop-sort/preview',data,actor.token,status);
  const commit=(data,actor=boss,status=200)=>call('PUT','/shop-sort',data,actor.token,status);
  const receipt=(data,actor=boss)=>call('POST','/shop-sort/reconcile',{requestKey:data.requestKey,operation:'sort'},actor.token);
  const submit=(data,user)=>app.inject({url:'/api/v1/shop-sort',method:'PUT',headers:{authorization:'Bearer '+user.token},payload:data});
  const customerList=(actor=customer,sort)=>call('GET','/shop/units',{page:1,pageSize:10,...(sort?{sort}:{})},actor.token);
  const approval=async(data,actor=boss)=>({...data,confirmed:true,requestKey:randomUUID(),reviewVersion:(await preview(data,actor)).reviewVersion});
  const shape=card=>[card.id,card.price,card.lotCount];
  const base=await read();
  const config=structuredClone(base.config);
  config.rules=[config.rules[0],{key:'price',enabled:true,dir:'asc'},...config.rules.slice(1,4)];
  config.brandOrder=['apple'];
  const ids=[id(2),id(3),id(4),id(6),id(12)];
  const proposed=body(config,ids,base.version);
  await t.test('排序预览只读，逐渠道核对卡片、同批折叠、价格和状态，禁止非老板、重复或夹带字段',async()=>{
    await read('',sales,403);
    await read('/history',peer,403);
    await preview(proposed,customer,403);
    await choose(ids,sales,403);
    const first=await choose(ids);
    assert.deepEqual(first.pins.map(x=>x.unitId),ids);
    assert.equal(first.pins[0].lotId,lot);
    assert.equal(first.pins[3].customer,false);
    assert.equal(first.pins[3].peer,false);
    assert.ok(first.pins[4].serialMasked.includes('*'));
    assert.doesNotMatch(JSON.stringify(first),/SORT-EXAMPLE|salesReceipts|attached|internal_note|cost/);
    for (const bad of [[id(12),id(12).toUpperCase()],rows.slice(0,21).map(x=>x.id),['bad-id']]) {
      await preview({...proposed,unitIds:bad},boss,400);
      await choose(bad,boss,400);
    }
    await preview({...proposed,unitIds:[randomUUID()]},boss,400);
    for (const extra of [{brandOrder:['apple',' apple ']},{viewDays:91},{rules:config.rules.slice(1)},
      {rules:config.rules.map((r,i)=>i===1?{...r,price:10}:r)}]) {
      await preview({...proposed,config:{...config,...extra}},boss,400);
    }
    await preview({...proposed,audience:'peer'},boss,400);
    const plan=await preview(proposed);
    assert.deepEqual(plan.channels.map(g=>g.channel),['customer','peer']);
    for(const [idx,actor] of [customer,peer].entries()) {
      const online=await customerList(actor);
      const {before,after,total}=plan.channels[idx];
      assert.equal(total,online.total);
      assert.deepEqual(before.map(shape),online.list.map(shape));
      assert.equal(after.length,10);
      assert.deepEqual(after.slice(0,3).map(x=>x.id),[id(1),id(idx?3:4),id(12)]);
      assert.equal(after[0].pinPosition,1);
      assert.equal(after[0].lotCount,2);
      assert.equal(after[0].price,idx?2001:4999);
      assert.equal(after[0].color,idx?'':'仅零售可见');
      assert.equal(after[0].priceType,idx?'wholesale':'retail');
      for (const card of after) for (const key of ['attributes','template_snapshot','wholesale','cost','imei1','serialNo','internalNote','priceVersion','attached'])
        assert.equal(Object.hasOwn(card,key),false);
      assert.doesNotMatch(JSON.stringify(after),/内部等级|SORT-EXAMPLE|编排测试内部备注/);
    }
    assert.equal((await read()).version,base.version);
    await call('PUT','/shop-sort/pins',{unitIds:ids},boss.token,409);
    await commit({...proposed,requestKey:randomUUID()},boss,400);
    await commit({...proposed,unitIds:[]},boss,400);
  });
  await t.test('首次发布的规则和置顶按同一版本生效，并发、丢回执、无写入封存和过时预览可核实',async()=>{
    const closed=await approval(proposed);
    assert.equal((await receipt(closed)).state,'closed');
    await commit(closed,boss,409);
    const stale=await approval(proposed);
    await owner.query('UPDATE units SET retail=retail+1 WHERE id=$1',[id(4)]);
    await commit(stale,boss,409);
    assert.equal((await read()).version,base.version);
    const data=await approval(proposed);
    await commit({...data,unitIds:ids.slice(1)},boss,409);
    await commit(data,second,409);
    const other=await approval(proposed,second);
    const plan=await preview(proposed),priceList=await customerList(customer,'price_asc');
    const replies=await Promise.all([submit(data,boss),submit(other,second)]);
    assert.deepEqual(replies.map(r=>r.statusCode).sort(),[200,409]);
    const [payload,actor,another]=replies[0].statusCode===200?[data,boss,second]:[other,second,boss];
    const stored=await read();
    assert.equal(stored.version,base.version+1);
    assert.deepEqual(stored.unitIds,ids);
    assert.deepEqual(stored.config,config);
    assert.equal((await receipt(payload,actor)).version,stored.version);
    assert.equal((await receipt(payload,another)).state,'closed');
    assert.equal((await commit(payload,actor)).version,stored.version);
    const history=await read('/history');
    assert.equal(history.list.length,1);
    assert.equal(history.list[0].pins,5);
    assert.equal(history.list[0].enabled,3);
    const row=await read('/history/'+stored.version);
    assert.deepEqual(row.unitIds,ids);
    assert.deepEqual(row.config,config);
    assert.deepEqual(row.pins.map(x=>x.unitId),ids);
    assert.deepEqual((await customerList(customer,'price_asc')).list.map(shape),priceList.list.map(shape));
    for (const [idx,person] of [customer,peer].entries()) {
      const online=await customerList(person);
      assert.deepEqual(online.list.map(shape),plan.channels[idx].after.map(shape));
      for (const card of online.list) assert.equal(Object.hasOwn(card,'pinPosition'),false);
    }
    const events=await owner.query("SELECT request_id,action FROM audit_logs WHERE object_id='shop-sort'");
    assert.equal(events.rowCount,2);
    assert.equal(events.rows[0].request_id,events.rows[1].request_id);
    await preview(proposed,boss,409);
  });
  await t.test('旧入口置顶与规则分别提交也检查同一个版本，组合查询不受草稿干扰',async()=>{
    const old=await read(),unitIds=ids.slice(1);
    const pins=await call('PUT','/shop-sort/pins',{unitIds,version:old.version},boss.token);
    assert.equal(pins.version,old.version+1);
    assert.equal(pins.pinned,unitIds.length);
    await commit({version:old.version,config:base.config},boss,409);
    const next=await commit({version:pins.version,config:base.config});
    assert.deepEqual((await read('/history/'+next.version)).unitIds,unitIds);
    const draft=structuredClone(config);
    draft.rules.forEach(r=>{r.enabled=false;});
    const plan=await preview(body(draft,[],next.version));
    assert.equal(plan.channels[0].after[0].pinPosition,null);
    assert.deepEqual((await read()).config,base.config);
  });
  await require('./ranking-page')(t,{app,call,boss,second,read,commit,approval});
};

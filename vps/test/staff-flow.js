const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');

module.exports = async function staffFlow(t, context) {
  const { app, call, owner, rpc, session, boss, sales, customer, fixturePhone } = context;
  const manager=await session({role:'manager'});
  const get=(path,params={},actor=boss,status)=>call('GET',path,params,actor.token,status);
  const post=(path,params,actor=boss,status)=>call('POST',path,params,actor.token,status);
  const raw=(data,actor=boss)=>app.inject({method:'POST',url:'/api/v1/staff/changes',payload:data,
    headers:{ Authorization:'Bearer '+actor.token }});
  const directory=(data={},...args)=>get('/staff/directory',data,...args);
  const matrix=(actor,status)=>get('/roles/matrix',{},actor,status);
  const profile=(id,actor,status)=>get('/staff/'+id+'/profile',{},actor,status);
  const review=(data,...args)=>post('/staff/changes/preview',data,...args);
  const commit=(data,...args)=>post('/staff/changes',data,...args);
  const check=(data,...args)=>post('/staff/changes/reconcile',{operation:data.operation,requestKey:data.requestKey},...args);
  const sign=async (data,actor=boss)=>{
    const { reviewVersion }=await review(data,actor);
    return { ...data,reviewVersion,requestKey:randomUUID(),reason:'确认人员变更',confirmed:true };
  };
  const apply=async (data,actor=boss)=>commit(await sign(data,actor),actor);
  const change=(row,operation,extra={})=>({ staffId:row.id, version:row.version, operation,...extra });
  const role=(m,key)=>m.list.find(r=>r.key===key);
  const staffId=async account=>(await owner.query('SELECT id FROM staff WHERE user_id=$1',[account.user.id])).rows[0].id;
  const login=async account=>{
    const token=require('../src/platform/gateway').newToken();
    const res=await rpc('api_staff_wechat_login',{ p_openid:account.openid,p_token_hash:createHash('sha256').update(token).digest('hex'),
      p_hours:1,p_request_id:randomUUID() });
    assert.equal(res.assurance,'staff');
    return { ...account,token };
  };
  const person=await session();
  let sid;

  await t.test('名册搜索、按需联系、预绑定与一次性入职回执，顾客访问不能充当员工登录',async ()=>{
    await directory({},sales,403);
    await matrix(customer,403);
    await directory({bucket:'testing'},boss,400);
    const data={ operation:'create',name:'库房 乙%',roleKey:'warehouse',phone:fixturePhone,userId:person.user.id };
    await review({...data,roleKey:'boss'},manager,403);
    await review({...data,phone:'12'},boss,400);
    await review({...data,userId:randomUUID()},boss,404);
    await review({...data,userId:manager.user.id},boss,409);
    await review({...data,permissions:[]},boss,400);
    const preview=await review(data,manager);
    assert.equal(preview.bound,1);
    assert.ok(preview.expose.includes('fullImei'));
    const body=await sign(data,manager);
    await commit({...body,name:'不能改名'},manager,409);
    await commit({...body,confirmed:false},manager,400);
    const [a,b]=await Promise.all([commit(body,manager),commit(body,manager)]);
    assert.deepEqual(a,b);
    sid=a.id;
    assert.equal(a.version,2);
    assert.equal((await check(body,manager)).id,sid);
    const read=await directory({keyword:'乙% 库房',roleKey:'warehouse'},manager);
    assert.equal(read.total,1);
    assert.equal(read.counts.bound,1);
    assert.equal(read.list[0].phoneTail,fixturePhone.slice(-4));
    assert.equal(read.list[0].lastLoginAt,null);
    assert.equal((await get('/staff',{keyword:'库房'},manager)).list.find(x=>x.id===sid).lastLoginAt,null);
    assert.equal((await directory({keyword:'%'},manager)).total,1);
    assert.equal((await directory({keyword:fixturePhone.slice(-4)},manager)).total,1);
    for(const value of [fixturePhone,person.user.id,person.openid]) {
      assert.ok(!JSON.stringify([preview,read,a]).includes(value));
      const command=(await owner.query('SELECT * FROM staff_commands WHERE request_key=$1',[body.requestKey])).rows[0];
      assert.ok(!JSON.stringify(command).includes(value));
    }
    await profile(sid,sales,403);
    await get('/staff/'+sid+'/contact',{},sales,403);
    assert.equal((await get('/staff/'+sid+'/contact',{},manager)).phone,fixturePhone);
    const before=await profile(sid);
    assert.equal(before.activeSessions,0);
    assert.equal(before.wechatBound,true);
    const user=await login(person);
    const after=await profile(sid,manager);
    assert.equal(after.activeSessions,1);
    assert.ok(after.lastLoginAt);
    assert.equal((await get('/auth/me',{},user)).role,'warehouse');
    assert.equal((await get('/auth/me',{},person)).role,'customer');
    const logs=await owner.query("SELECT action,request_id FROM audit_logs WHERE object_id=$1 AND action IN ('新增员工','绑定员工微信') ORDER BY id",[sid]);
    assert.deepEqual(logs.rows.map(x=>x.action),['新增员工','绑定员工微信']);
    assert.equal(logs.rows[0].request_id,logs.rows[1].request_id);
    const end=await sign(change(after,'logout'));
    const second=await login(person);
    await commit(end,boss,409);
    await apply(change(after,'logout'));
    await get('/auth/me',{},second,401);
    await get('/auth/me',{},user,401);
    assert.equal((await get('/auth/me',{},person)).role,'customer');
    assert.equal((await profile(sid)).activeSessions,0);
    assert.equal((await profile(sid)).lastLoginAt!==null,true);
  });

  await t.test('两个管理员同版改岗与改联系电话，旧预览不能覆盖，停用、解绑、恢复与重新预绑',async ()=>{
    const initial=await profile(sid);
    const data=change(initial,'edit',{name:'库房丙',roleKey:'sales',phone:''});
    const delta=await review(data);
    assert.equal(delta.changedPhone,true);
    assert.ok(delta.add.includes('sales:create'));
    assert.ok(delta.hide.includes('fullImei'));
    const a=await sign(data),b=await sign({...data,name:'另一个姓名'},manager);
    const pair=await Promise.all([raw(a),raw(b,manager)]);
    assert.deepEqual(pair.map(r=>r.statusCode).sort(),[200,409]);
    const edited=await profile(sid);
    assert.equal(edited.version,initial.version+1);
    assert.equal(edited.roleKey,'sales');
    assert.equal(edited.phoneTail,null);
    const phoneOnly=await apply(change(edited,'edit',{name:edited.name,roleKey:edited.roleKey,phone:fixturePhone}));
    assert.equal(phoneOnly.version,edited.version+1);
    const user=await login(person);
    const paused=await apply(change(phoneOnly,'disable'));
    await get('/auth/me',{},user,401);
    const disabled=await directory({bucket:'disabled',keyword:'丙'});
    assert.equal(disabled.total,Number(edited.name.includes('丙')));
    const free=await apply(change(paused,'unbind'));
    await review(change(free,'bind',{userId:person.user.id}),boss,409);
    const active=await apply(change(free,'enable'));
    assert.equal((await directory({bucket:'unbound',keyword:edited.name})).total,1);
    const nextPerson=await session();
    const attempt=await sign(change(active,'bind',{userId:nextPerson.user.id}));
    assert.equal((await check(attempt)).state,'closed');
    await commit(attempt,boss,409);
    const bound=await apply(change(active,'bind',{userId:nextPerson.user.id}));
    assert.equal(bound.version,active.version+1);
    assert.equal((await profile(sid)).lastLoginAt,null);
    await review(change(await profile(await staffId(boss)),'disable'),boss,400);
    await review(change(await profile(await staffId(manager)),'edit',{name:'店长',roleKey:'finance'}),manager,400);
    await review(change(await profile(await staffId(boss)),'unbind'),manager,403);
    await review(change(await profile(sid),'edit',{name:'丙',roleKey:'boss'}),manager,403);
  });

  await t.test('变更权限同时核对有效会话和受影响成员，人员变化及并发更新不会静默覆盖',async ()=>{
    const current=await matrix(), row=role(current,'sales');
    const data={operation:'role',roleKey:'sales',version:row.version,
      permissions:row.permissions.filter(x=>x!=='share:do'),visibleFields:row.visibleFields.filter(x=>x!=='wholesalePrice')};
    assert.equal(role(current,'boss').editable,false);
    assert.equal((await matrix(manager)).canEdit,false);
    await review(data,manager,403);
    await review({...data,roleKey:'boss'},boss,400);
    await review({...data,visibleFields:['unregistered']},boss,400);
    const delta=await review(data);
    assert.equal(delta.affected,row.staffCount);
    assert.deepEqual(delta.remove,['share:do']);
    assert.deepEqual(delta.hide,['wholesalePrice']);
    assert.ok(delta.sample.length);
    const before=await sign(data);
    await apply({operation:'create',roleKey:'sales',name:'核对期间入职'});
    await commit(before,boss,409);
    const [a,b]=await Promise.all([sign(data),sign(data)]);
    const results=await Promise.all([raw(a),raw(b)]);
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
    assert.equal((await get('/auth/me',{},sales)).visibleFields.includes('wholesalePrice'),false);
    const edited=role(await matrix(),'sales');
    const restored=await apply({...data,version:edited.version,permissions:row.permissions,visibleFields:row.visibleFields});
    assert.equal(restored.version,row.version+2);
    assert.ok((await get('/auth/me',{},sales)).permissions.includes('share:do'));
  });

  await t.test('停用维修工程师，同一事务交接未结工单，现场临时增加的工单阻止旧提交',async ()=>{
    const from=await session({role:'engineer'}), to=await session({role:'engineer'});
    const source=await staffId(from), target=await staffId(to);
    async function add() {
      const data={kind:'external',phone:fixturePhone,model:'岗位交接机',customer:'客户',fault:'无法开机',requestKey:randomUUID(),engineerId:from.user.id};
      return (await post('/repair-orders',data)).id;
    }
    const first=await add(), info=await profile(source);
    assert.equal(info.repairs,1);
    assert.ok(info.replacements.some(item=>item.id===target));
    const payload=change(info,'disable',{handoff:target});
    const early=await sign(payload);
    const second=await add();
    await commit(early,boss,409);
    assert.equal((await profile(source)).status,'active');
    const out=await apply(payload);
    assert.equal(out.transferred,2);
    assert.equal((await profile(target)).repairs,2);
    await get('/auth/me',{},from,401);
    for(const id of [first,second]) {
      const current=await get('/repair-orders/'+id,{view:'record'},to);
      assert.equal(current.engineerId,to.user.id);
      assert.equal(current.version,2);
    }
  });
  await require('./staff-page')(t,{...context,manager,apply,profile,matrix,sid});
};

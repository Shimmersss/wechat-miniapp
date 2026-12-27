const { randomUUID }=require('node:crypto');
const assert=require('node:assert/strict');
const sharp=require('sharp');

module.exports=async function storefront(t,ctx) {
  const { app,owner,boss,call,customer,sales,session,upload,publicImage,internalImage }=ctx;
  const second=await session({role:'manager'});
  await owner.query("UPDATE staff SET role_key='boss' WHERE user_id=$1",[second.user.id]);
  const get=(suffix='',person=boss,status=200)=>call('GET','/shop-home'+suffix,{},person.token,status);
  const preview=(input,person=boss,status=200)=>call('POST','/shop-home/preview',input,person.token,status);
  const commit=(input,person=boss,status=200)=>call('PUT','/shop-home',input,person.token,status);
  const check=(input,person=boss)=>call('POST','/shop-home/reconcile',{operation:'home',requestKey:input.requestKey},person.token);
  const text=(id,body,extra={})=>({id,type:'text',enabled:true,position:'top',title:'本周上新',body,tone:'accent',...extra});
  const image=async()=>{
    const data=await sharp({create:{width:620,height:400,channels:3,background:'#006055'}}).png().toBuffer();
    const file=await upload(data,'public',{mediaType:'image',bizType:'shop_home'});
    return {id:'picture1',type:'image',enabled:true,position:'top',fileId:file.fileId,caption:'图片说明',fit:'cover'};
  };
  const previewed=async(input,user)=>{
    const plan=await preview(input,user);
    return {...input,requestKey:randomUUID(),reviewVersion:plan.reviewVersion,confirmed:true};
  };
  const base=await get();
  const poster=await image();
  let latest;
  await t.test('海报排期按北京时间包含开始分钟，剔除结束分钟、停用和不可用图片，发布前后内容隔离',async()=>{
    const startAt='2028-02-29T00:00',endAt='2028-03-01T00:00';
    const sample=[text('scheduled','本日内容',{startAt,endAt}),text('paused','暂停',{enabled:false}),{...poster,fileId:internalImage.fileId}];
    const windows=await owner.query(`SELECT jsonb_array_length(shop_home_active($1,t)) AS n FROM
      unnest(ARRAY['2028-02-28T15:59:59Z','2028-02-28T16:00:00Z','2028-02-29T15:59:59Z','2028-02-29T16:00:00Z']::timestamptz[]) t`,[{blocks:sample}]);
    assert.deepEqual(windows.rows.map(r=>r.n),[0,1,1,0]);
    const draft=blocks=>({version:base.version,config:{blocks}});
    for (const extra of [{startAt:'2026-02-29T15:00'},{endAt:'2027-12-31T24:00'},{startAt,endAt:startAt},{startAt:endAt,endAt:startAt},
      {keyword:'https://invalid.example'},{url:'never'},{keyword:'商品&price=1'},{tone:'invalid'},{title:'\u0000'},{keyword:'?scene=123'}])
      await preview(draft([text('post1','内容',extra)]),boss,400);
    for (const file of [publicImage,internalImage]) await preview(draft([{...poster,fileId:file.fileId}]),boss,400);
    await preview(draft([poster]),second,400);
    await preview(draft([poster]),sales,403);
    await get('/history',customer,403);
    await get('/history/1',sales,403);
    const page=await call('GET','/shop/units',{includeHome:true});
    const proposed=draft([
      text('post1',' 预约到店\n\n\n\n当面核验 ',{keyword:' ｉＰｈｏｎｅ ２５６Ｇ ',tone:'ink'}),
      poster,text('past1','已结束',{endAt:'2020-01-01T00:00'}),text('off001','未启用',{enabled:false}),
      text('next1','未开始',{startAt:'2077-01-01T00:00'})
    ]);
    const plan=await preview(proposed);
    assert.deepEqual(plan.active,['post1','picture1']);
    assert.equal(plan.config.blocks[0].keyword,'iPhone 256G');
    assert.equal((await get()).version,base.version);
    assert.deepEqual((await call('GET','/shop/home',{})).blocks.map(i=>i.id),page.blocks.map(i=>i.id));
    const payload=await previewed(proposed);
    await commit({...payload,confirmed:false},boss,400);
    await commit({...payload,config:{blocks:[]}},boss,409);
    const [first,again]=await Promise.all([commit(payload),commit(payload)]);
    assert.deepEqual(first,again);
    assert.equal(first.version,base.version+1);
    assert.equal((await check(payload)).version,first.version);
    assert.equal((await check(payload,second)).state,'closed');
    const feed=await call('GET','/shop/units',{includeHome:true});
    assert.notEqual(feed.stamp,page.stamp);
    assert.deepEqual(feed.blocks.map(r=>r.id),plan.active);
    assert.ok(!JSON.stringify(feed.blocks).includes('未开始'));
    assert.equal(feed.blocks[0].body,'预约到店\n\n当面核验');
    assert.equal(feed.blocks[1].fit,'cover');
    assert.ok(feed.homeNow>0);
    const saved=(await owner.query('SELECT response FROM storefront_commands WHERE actor_id=$1 AND request_key=$2',[boss.user.id,payload.requestKey])).rows[0];
    assert.deepEqual(saved.response,{operation:'home',version:first.version});
    const current=await get();
    const old=await get('/history/'+first.version,second);
    assert.equal(old.config.blocks[1].fileId,poster.fileId);
    assert.ok(old.config.blocks[1].imageUrl);
    assert.equal(old.version,current.version);
    assert.equal((await get('/history')).list[0].count,5);
    await get('/history/9999',boss,404);
    latest=proposed.config.blocks;
  });

  await t.test('两个老板同版发布竞争，丢失回执与迟到提交，使用历史海报只能生成更高版本',async()=>{
    const {version}=await get();
    const live={config:{blocks:[text('text001','已核对营业时间')]},version};
    const aborted=await previewed(live);
    assert.equal((await check(aborted)).state,'closed');
    await commit(aborted,boss,409);
    const a=await previewed(live),b=await previewed({config:{blocks:[poster]},version},second);
    const submit=(payload,actor)=>app.inject({method:'PUT',url:'/api/v1/shop-home',payload,headers:{authorization:'Bearer '+actor.token}});
    const res=await Promise.all([submit(a,boss),submit(b,second)]);
    assert.deepEqual(res.map(r=>r.statusCode).sort(),[200,409]);
    const receipt=await check(...(res[0].statusCode===200?[a,boss]:[b,second]));
    assert.equal(receipt.version,version+1);
    await preview(live,boss,409);
    const old=await get('/history/'+version,second);
    assert.equal(old.config.blocks[1].fileId,poster.fileId);
    const next=await commit(await previewed({config:{blocks:latest},version:receipt.version},second),second);
    assert.equal(next.version,version+2);
    const last=await get('/history');
    assert.deepEqual(last.list.slice(0,3).map(r=>r.version),[version+2,version+1,version]);
    const raw=await owner.query("SELECT config FROM storefront_publications WHERE section='home'");
    assert.ok(!JSON.stringify(raw.rows).includes('imageUrl'));
  });
  await require('./home-page')(t,{app,call,boss,second,sales,customer,get,commit,previewed});
  await require('./shop-ranking')(t,{app,owner,session,call,boss,second,sales,customer});
};

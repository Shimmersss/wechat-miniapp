const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const sharp = require('sharp');
const { isImei } = require('../../miniprogram/utils/validate');

function code(n, tac = '99000810') {
  const prefix = tac + String(n).padStart(6, '0');
  return Array.from({length:10}, (_,i) => prefix+i).find(isImei);
}

module.exports = async function loanFlow(t, context) {
  const { app, call, owner, boss, warehouse, sales, customer, upload, fixturePhone } = context;
  const get = (url, body = {}, role = boss, status) => call('GET', url, body, role.token, status);
  const post = (url, body, role = boss, status) => call('POST', url, body, role.token, status);
  const proof = async (color, scope = 'internal') => upload(await sharp({
    create: { width: 96, height: 72, channels: 3, background: color }
  }).png().toBuffer(), scope);
  const verify = (d,...rest) => post('/loans/verify',d,...rest);
  const board = (q,...rest) => get('/loans',{view:'board',...q},...rest);
  const today = (await board()).today;
  const detail = (id,...rest) => get('/loans/'+id,{view:'record'},...rest);
  const evidence = (id, eventId, q, ...rest) => get('/loans/'+id+'/evidence',{eventId,...q},...rest);
  const check = (operation, requestKey, ...rest) => post('/loans/reconcile',{operation,requestKey},...rest);
  const op = (version, fields = {}) => ({version,view:'work',requestKey:randomUUID(),reason:'核验登记',...fields});
  const make = async (plan, fields = {}) => ({
    ...plan, view:'work', requestKey:randomUUID(), handoverVersion:(await verify(plan)).handoverVersion,
    counterparty:'样机交接方', phone:fixturePhone, dueAt:today, reason:'线下试用', remark:'仅店内备注', ...fields
  });
  const back = (id, d, ...rest) => post('/loans/'+id+'/return',d,...rest);
  const finish = (id, d, ...rest) => post('/loans/'+id+'/recheck',d,...rest);
  const remove = (id,d,role = boss,status) => call('DELETE','/loans/'+id,d,role.token,status);
  const receipt = (unitId,file,fields) => ({unitId,condition:'检查完好',photos:[file],...fields});
  const statusOf = async id => (await owner.query('SELECT status FROM units WHERE id=$1',[id])).rows[0].status;
  const model = (category,name) => post('/models',{category,name,brandLabel:'交接器材',series:'测试组'});
  const cable = await model('accessory','出借配件'), other = await model('accessory','借入器材');
  const tablet = await model('tablet','交接平板');
  const supplier = await post('/suppliers',{name:'借还设备来源'});
  const add = async (serialNo,modelId=cable.id) => (await post('/inbound/units',{
    modelId,serialNo,supplierId:supplier.id,templateVersion:(await get('/models/'+modelId+'/form')).version,
    requestKey:randomUUID(),attributes:{color:'黑色',grade:'99新'},cost:'17.90',retail:'39',wholesale:'20',agentBase:'22',
    inspectionConfirmed:true,flags:{showInShop:false,shareAgent:false,sharePeer:false}
  })).id;
  const first = await add('OUTPUT-01'), second = await add('OUTPUT-02'), third = await add('OUTPUT-03');
  const dispatch = {type:'loan_out',unitIds:[second,first,third]};
  let loanId;

  await t.test('借还选机不猜短码，批量按勾选顺序，重试及迟到交接只可能落一单', async () => {
    await board({},customer,403);
    await board({dueAt:'2027-02-29'},boss,400);
    await verify(dispatch,sales,403);
    await verify({...dispatch,unitIds:[first,first]},boss,400);
    await verify({type:'loan_out',codes:['PUT-02']},boss,404);
    await verify({type:'loan_out',codes:[first,'OUTPUT-01']},boss,400);
    const matched = await verify({type:'loan_out',codes:['output-02',first,third]});
    assert.deepEqual(matched.list.map(x=>x.unitId),dispatch.unitIds);
    assert.equal((await verify(dispatch)).handoverVersion,matched.handoverVersion);
    await add('OUTPUT-01',other.id);
    await verify({type:'loan_out',codes:['OUTPUT-01']},boss,409);
    const photo = await proof('#345abc');
    const d = await make(dispatch,{photos:[photo]});
    await post('/loans',{...d,dueAt:'2000-01-01'},boss,400);
    await post('/loans',{...d,deposit:10},boss,400);
    await post('/loans',{...d,handoverVersion:'b'.repeat(32)},boss,409);
    await post('/loans',{...d,photos:[await proof('#ff0000','public')]},boss,400);
    const late = randomUUID();
    assert.equal((await check('create',late)).state,'closed');
    await post('/loans',{...d,requestKey:late},boss,409);
    const [created,replay] = await Promise.all([post('/loans',d),post('/loans',d)]);
    loanId = created.id;
    assert.deepEqual(replay,created);
    assert.deepEqual(await check('create',d.requestKey),{...created,state:'committed'});
    assert.equal((await check('create',d.requestKey,warehouse)).state,'closed');
    await post('/loans',{...d,reason:'另一份'},boss,409);
    await verify(dispatch,boss,409);
    const summary = await board({keyword:'样机 出借配件',dueAt:today});
    assert.equal(summary.total,1);
    assert.equal(summary.counts.outgoing,3);
    assert.equal(summary.week[0].qty,3);
    assert.equal(summary.list[0].phoneTail,fixturePhone.slice(-4));
    assert.equal(JSON.stringify(summary).includes(fixturePhone),false);
    assert.equal(JSON.stringify(summary).includes(photo.fileId),false);
    const row = await detail(loanId);
    assert.equal(row.openCount,3);
    assert.deepEqual(row.items.map(x=>x.unitId),dispatch.unitIds);
    assert.equal(row.items[0].serialNo,undefined);
    assert.equal(row.timeline[0].photoCount,1);
    assert.equal((await evidence(loanId,row.timeline[0].id,{},warehouse)).list[0].fileId,photo.fileId);
    assert.equal((await get('/loans/'+loanId,{view:'contact'},warehouse)).phone,fixturePhone);
    await get('/loans/'+loanId,{view:'contact'},sales,403);
    await evidence(loanId,row.timeline[0].id,{},customer,403);
    await evidence(loanId,randomUUID(),{},boss,404);
    await back(loanId,op(1,{items:[receipt(first,photo)]}),boss,400);
    for (const id of dispatch.unitIds) assert.equal(await statusOf(id),'loaned_out');
  });

  await t.test('部分归还和待复检并存，照片与损坏逐台对应，凭真实复检通过流水完结',async () => {
    if (!loanId) assert.fail('缺借还单');
    const codes = {type:'return',id:loanId,codes:['OUTPUT-01','OUTPUT-02']};
    assert.deepEqual((await verify(codes)).list.map(x=>x.unitId),[first,second]);
    await verify({...codes,codes:[randomUUID()]},boss,404);
    const one = await proof('#34bbcd'),two = await proof('#aaccbd');
    const wrong = op(1,{items:[receipt(first,one),receipt(randomUUID(),two)]});
    await back(loanId,wrong,boss,409);
    assert.equal(await statusOf(first),'loaned_out');
    const body = op(1,{items:[receipt(first,one,{damage:'外壳划痕'}),receipt(second,two)]});
    await back(loanId,body,warehouse,400);
    const a = await back(loanId,body);
    assert.equal((await back(loanId,body)).version,2);
    assert.equal((await check('return',body.requestKey)).version,2);
    await back(loanId,{...body,requestKey:randomUUID()},boss,409);
    await verify(codes,boss,409);
    const current = await detail(a.id);
    assert.equal(current.openCount,1);
    assert.equal(current.recheckCount,2);
    assert.equal(current.readyCount,0);
    assert.equal(current.items[1].damage,'外壳划痕');
    assert.equal(current.items[1].canRecheck,true);
    const event = current.timeline[0];
    assert.equal(event.photoCount,2);
    assert.equal((await evidence(loanId,event.id,{unitId:first})).list[0].fileId,one.fileId);
    assert.equal((await evidence(loanId,event.id,{unitId:second})).list[0].fileId,two.fileId);
    await evidence(loanId,event.id,{unitId:third},boss,404);
    const counts = await board({keyword:current.no,status:'returned_recheck'});
    assert.equal(counts.counts.active,1);
    assert.equal(counts.counts.returned_recheck,1);
    assert.equal(counts.counts.inspection,2);
    assert.equal(counts.week[0].qty,1);
    await finish(loanId,op(2,{unitIds:[first]}),boss,409);
    const form = await get('/units/'+first+'/recheck-form');
    await post('/units/'+first+'/recheck',{result:'pass',inspectionVersion:form.inspectionVersion,reason:'实机复检通过'});
    assert.equal((await detail(loanId)).readyCount,1);
    assert.equal((await board({keyword:current.no})).list[0].readyCount,1);
    assert.equal((await post('/loans/candidates',{unitIds:[first]})).total,0);
    await verify({type:'loan_out',unitIds:[first]},boss,409);
    await finish(loanId,op(2,{unitIds:[first,second]}),boss,409);
    assert.equal((await detail(loanId)).readyCount,1);
    const recheck = op(2,{unitIds:[first]});
    await finish(loanId,recheck,warehouse);
    assert.equal((await check('recheck',recheck.requestKey,warehouse)).version,3);
    const row = await detail(loanId);
    assert.equal(row.closedCount,1);
    assert.equal(row.readyCount,0);
    assert.equal(row.recheckCount,1);
    assert.equal(await statusOf(first),'in_stock');
    await remove(loanId,op(2),boss,409);
    await remove(loanId,op(3),warehouse,403);
    const cancel = op(3);
    assert.equal((await remove(loanId,cancel)).deleted,true);
    assert.equal((await check('void',cancel.requestKey)).deleted,true);
    assert.equal(await statusOf(second),'recheck');
    assert.equal(await statusOf(third),'in_stock');
    await detail(loanId,boss,404);
    await evidence(loanId,event.id,{},boss,404);
  });

  await t.test('外部货权、平板双标识、取消自有库存占用与已归还同机再次借入的快照',async () => {
    const phone = {modelId:'iphone-air',imei1:code(1),imei2:code(2),condition:'used',grade:'99新',storage:'256G',description:'借入内部情况'};
    const pad = {modelId:tablet.id,serialNo:'TAB-0102',imei1:code(3),condition:'new'};
    const input = {type:'borrow_in',devices:[phone,pad]};
    const wrong = (device,expected) => verify({type:'borrow_in',devices:[device]},boss,expected);
    await wrong({...phone,imei2:phone.imei1},400);
    await wrong({...phone,condition:'99新'},400);
    await wrong({...phone,storage:'无效选项超出模板取值范围'},400);
    await wrong({...phone,imei1:code(1,'99000311')},409);
    await wrong({...pad,serialNo:''},400);
    await wrong({...pad,modelId:cable.id},400);
    await wrong({modelId:cable.id,serialNo:'OUTPUT-01'},409);
    const create = await make(input,{counterparty:'交换商户'});
    const {id} = await post('/loans',create);
    const row = await detail(id);
    const [a,b] = row.items.map(x=>x.unitId);
    assert.equal(row.items[0].grade,'99新');
    assert.equal(row.items[1].condition,'new');
    assert.equal(row.items[0].description,phone.description);
    assert.equal(row.items[1].serialMasked,'TA****102');
    const matching = codes => verify({type:'return',id,codes});
    assert.deepEqual((await matching([phone.imei2,pad.serialNo])).list.map(x=>x.unitId),[a,b]);
    assert.equal((await matching([pad.imei1])).list[0].unitId,b);
    await verify({type:'return',id,codes:[phone.imei1,phone.imei2]},boss,400);
    await verify(input,boss,409);
    await verify({type:'loan_out',unitIds:[a]},boss,409);
    await get('/shop/units/'+a,{},customer,404);
    const {rows:[saved]} = await owner.query("SELECT permissions,visible_fields FROM roles WHERE role_key='warehouse'");
    try {
      await owner.query("UPDATE roles SET visible_fields='[]',permissions='[\"loan:manage\"]' WHERE role_key='warehouse'");
      for (const record of [await detail(id,warehouse),await get('/loans/'+id,{},warehouse)]) {
        const raw = JSON.stringify(record);
        for (const hidden of [phone.imei1,phone.imei2,pad.serialNo,phone.description,create.remark,create.reason]) {
          assert.equal(raw.includes(hidden),false,hidden);
        }
      }
      await verify(dispatch,warehouse,403);
      const hit = await verify({type:'return',id,codes:[phone.imei1]},warehouse);
      assert.equal(hit.list[0].imei1,undefined);
    } finally {
      await owner.query("UPDATE roles SET permissions=$1,visible_fields=$2 WHERE role_key='warehouse'",
        [JSON.stringify(saved.permissions),JSON.stringify(saved.visible_fields)]);
    }
    const photo = await proof('#aab33d');
    const operation = op(1,{items:[receipt(a,photo),receipt(b,photo)]});
    const raw = () => app.inject({method:'POST',url:'/api/v1/loans/'+id+'/return',
      headers:{Authorization:'Bearer '+boss.token},payload:{...operation,requestKey:randomUUID()}});
    assert.deepEqual((await Promise.all([raw(),raw()])).map(r=>r.statusCode).sort(),[200,409]);
    assert.equal(await statusOf(b),'returned');
    assert.equal((await detail(id)).status,'closed');
    await wrong({...phone,imei2:''},409);
    await wrong({...pad,imei1:code(4)},409);
    const revised = {...input,devices:[{...phone,condition:'new',description:'再次交接'},pad]};
    assert.ok((await verify(revised)).list.every(x=>x.repeat));
    const next = await post('/loans',await make(revised));
    assert.deepEqual((await detail(next.id)).items.map(x=>x.unitId),[a,b]);
    assert.equal((await detail(id)).items[0].description,phone.description);
    assert.equal((await owner.query("SELECT from_status FROM inventory_ledger WHERE unit_id=$1 AND doc_id=$2",[b,next.id])).rows[0].from_status,'returned');
    await remove(next.id,op(1));
    assert.equal(await statusOf(b),'returned');
  });
  await require('./loan-page')(t,{...context,proof,add,detail,cable,code,back,op,receipt});
};

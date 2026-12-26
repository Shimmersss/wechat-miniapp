const assert = require('node:assert/strict');
const { openPage,tap } = require('./page-driver');
const { encodeDeviceLabel } = require('../../miniprogram/utils/device-label-code');

function discard(driver, suffix) {
  const original = driver.wx.request;
  driver.wx.request = options => original(options.url.endsWith(suffix) && options.method !== 'GET' ? {
    ...options,success:()=>options.fail({errMsg:'request:fail timeout'})
  } : options);
}
async function confirm(driver, fn, yes = true) {
  const result = fn();
  await driver.idle();
  driver.confirm(yes);
  await result;
  await driver.idle();
}

module.exports = async function loanPage(t, context) {
  const {app,call,boss,warehouse,fixturePhone,proof,add,detail,cable,code,back,op,receipt} = context;
  const dir = 'packages/staff/loans/';
  const open = (test,route,query,storage,user = boss) => openPage(test,{
    app,call,token:user.token,route:dir+route,query,storage
  });
  const fill = async p => {
    await p.onNext();
    for (const [key,value] of Object.entries({counterparty:'交接页面客户',phone:fixturePhone,dueAt:p.data.days[0].day,reason:'登记用途'}))
      p.onInput(tap({key},value));
    await p.onNext();
    assert.equal(p.data.step,2,p.data.error);
    assert.ok(!p.data.review.phone.includes(fixturePhone));
  };
  let id;
  const [one,two,three] = [await add('PAGE-LOAN-A'),await add('PAGE-LOAN-B'),await add('PAGE-LOAN-C')];
  await t.test('带入库存、标签与手填，建单丢失响应，重进工作台只查原提交',async test=>{
    const d = await open(test,'edit',{unitId:one});
    const p = d.page;
    assert.equal(p.data.items[0].unitId,one);
    d.wx.scanCode = options=>options.success({result:encodeDeviceLabel(two)});
    await p.onScanUnit();
    assert.equal(p.data.items.length,2);
    p.onCode(tap({},'S/N: PAGE-LOAN-B'));
    await p.onAddCode();
    assert.match(p.data.error,/已有/);
    p.onCode(tap({},'S/N: PAGE-LOAN-C'));
    await p.onAddCode();
    assert.equal(p.inventoryExclusions().length,3);
    await fill(p);
    discard(d,'/loans');
    await Promise.all([p.onSubmit(),p.onSubmit()]);
    assert.equal(p.data.pending?.operation,'create',p.data.error);
    assert.equal(d.requests.filter(x=>x.method==='POST'&&x.url.endsWith('/loans')).length,1);
    const pending = d.load('utils/loan-pending').keyFor(p.data.user);
    const record = JSON.stringify(d.storage.get(pending));
    for (const field of [fixturePhone,'交接页面客户','登记用途',one]) assert.equal(record.includes(field),false);
    assert.ok(d.load('utils/dashboard-todos').withDrafts([],p.data.user).some(x=>x.key==='pendingLoan'));
    p.onHide();
    const other = await open(test,'index',{},d.storage,warehouse);
    assert.equal(other.page.data.pending,null);
    other.page.onHide();
    const reopened = await open(test,'index',{},d.storage);
    const list = reopened.page;
    assert.equal(list.data.pending.operation,'create');
    await list.onResolve();
    id = reopened.navigation.at(-1).split('id=')[1];
    assert.equal((await detail(id)).openCount,3);
    assert.equal(reopened.storage.has(pending),false);
    assert.equal(reopened.requests.filter(x=>x.method==='POST'&&x.url.endsWith('/loans')).length,0);
    await list.onFilter(tap({key:'active',type:'loan_out'}));
    await list.onDay(tap({day:list.data.today}));
    assert.equal(list.data.type,'loan_out');
    assert.ok(list.data.list.some(r=>r.id===id));
    list.onInput(tap({},'交接页面客户'));
    await list.onSearch();
    assert.equal(list.data.total,1);
    assert.equal(list.data.counts.outgoing,3);
  });

  await t.test('按需取电话和凭证，逐台检查同批照片，版本冲突后保留未还行，归还与完结均可单独核对',async test=>{
    const d = await open(test,'detail',{id});
    const p = d.page;
    assert.equal(p.data.detail?.items.length,3,p.data.error);
    assert.equal(p.data.phone,'');
    await p.onContact(tap());
    assert.equal(p.data.phone,fixturePhone);
    p.onHide();
    assert.equal(p.data.phone,'');
    await p.onShow();
    p.onStartReturn(tap());
    assert.equal(p.data.phase,'choose');
    d.wx.scanCode = options=>options.success({result:encodeDeviceLabel(one)});
    await p.onScan();
    p.onCode(tap({},'PAGE-LOAN-B'));
    await p.onMatch();
    assert.equal(p.data.selected.length,2);
    p.onInspect(tap());
    p.onReturnValue(tap({key:'condition',value:'外观异常'}));
    p.onNextReturn();
    assert.match(p.data.error,/损坏/);
    p.onReturnValue(tap({key:'damage'},'边缘划痕'));
    p.onNextReturn();
    assert.match(p.data.error,/照片/);
    const image = await proof('#6767bc');
    p.setData({photos:[image]});
    await confirm(d,()=>p.onSetShared());
    p.onNextReturn();
    assert.equal(p.data.target.unitId,two);
    assert.equal(p.data.photos.length,0);
    p.onUseShared();
    p.onReturnValue(tap({key:'condition',value:'外观及功能正常'}));
    p.onNextReturn();
    assert.equal(p.data.phase,'review');
    p.onMethod(tap({value:'店内当面归还'}));
    await back(id,op(1,{items:[receipt(one,await proof('#34aaff'))]}));
    await p.onSubmitReturn();
    assert.equal(p.data.stale,true);
    await p.onRebase();
    assert.equal(p.data.selected.length,1);
    p.onInspect(tap());
    assert.equal(p.data.target.unitId,two);
    assert.equal(p.data.photos[0].fileId,image.fileId);
    p.onNextReturn();
    discard(d,'/return');
    await p.onSubmitReturn();
    assert.equal(p.data.pending.operation,'return');
    await p.onResolve();
    assert.equal(p.data.phase,'');
    assert.equal(p.data.detail.openCount,1);
    const row = p.data.detail.items.find(x=>x.unitId===two);
    assert.equal(row.canRecheck,true);
    await p.onEvidence(tap({event:row.returnEvent,unit:two}));
    assert.equal(p.data.evidence.list[0].fileId,image.fileId);
    p.onPreview(tap({index:0}));
    assert.ok(d.previews[0].current);
    p.onCloseEvidence();
    p.onUnit(tap({id:two,recheck:true}));
    assert.ok(d.navigation.at(-1).endsWith('?id='+two+'&recheck=1'));
    p.onHide();
    const record = await openPage(test,{app,call,token:boss.token,route:'packages/staff/inventory/detail',query:{id:two,recheck:'1'}});
    assert.equal(record.page.data.editor?.kind,'recheck');
    record.page.onResult(tap({value:'pass'}));
    await confirm(record,()=>record.page.onSave());
    assert.equal(record.page.data.detail.status,'in_stock');
    record.page.onHide();
    await p.onShow();
    assert.equal(p.data.detail.readyCount,1);
    assert.equal(p.data.detail.inspectCount,1);
    p.onFilter(tap({key:'ready'}));
    assert.equal(p.data.filtered[0].unitId,two);
    discard(d,'/recheck');
    await confirm(d,()=>p.onFinish(tap()));
    assert.equal(p.data.pending.operation,'recheck');
    await p.onResolve();
    assert.equal(p.data.detail.closedCount,1);
    await confirm(d,()=>p.onVoid(),false);
    discard(d,'/loans/'+id);
    await confirm(d,()=>p.onVoid());
    assert.equal(p.data.pending.operation,'void');
    await p.onResolve();
    assert.equal(d.navigation.at(-1),'/'+dir+'index');
  });

  await t.test('连录同款沿用规格、清空串码，双卡冲突禁止提交，存储失败不发请求',async test=>{
    const d = await open(test,'edit',{type:'borrow_in'});
    const p = d.page;
    await p.chooseModel({id:'iphone-air'});
    p.onDeviceInput(tap({key:'imei1'},code(13)));
    p.onDeviceInput(tap({key:'imei2'},code(14)));
    p.onDeviceInput(tap({key:'storage'},'256G'));
    await p.onSaveDevice(tap({repeat:true}));
    assert.equal(p.data.items.length,1,p.data.error);
    assert.equal(p.data.editor.values.storage,'256G');
    assert.equal(p.data.editor.values.imei1,undefined);
    p.onDeviceInput(tap({key:'imei1'},code(14)));
    await p.onSaveDevice(tap());
    assert.match(p.data.error,/重复/);
    p.onCancelDevice();
    await p.chooseModel(cable);
    p.onDeviceInput(tap({key:'serialNo'},'Sn: BORROW-803'));
    await p.onSaveDevice(tap());
    assert.equal(p.data.items.length,2);
    await fill(p);
    const original = d.wx.setStorageSync;
    d.wx.setStorageSync = (key,data)=>{
      if (key.startsWith('loan_pending')) throw Error('full');
      original(key,data);
    };
    await p.onSubmit();
    assert.match(p.data.error,/存储/);
    assert.equal(d.requests.filter(x=>x.method==='POST'&&x.url.endsWith('/loans')).length,0);
  });
};

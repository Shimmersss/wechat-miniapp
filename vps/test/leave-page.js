const assert = require('node:assert/strict');
const {openPage, tap} = require('./page-driver');
const settings = list => ({
  enableAlertBeforeUnload({message}) {list.push(message);},
  disableAlertBeforeUnload() {list.push('');}
});
const tabs = (frame,active) => frame.mount('#staff-tabs','components/staff-tabbar/index',{active});

module.exports = async function leavePage(t,{open,manager,pick,confirm,boss,call,app}) {
  await t.test('收银选机离开拦截，取消上传恢复原提示；跨页挂单需确认，不泄露备注，返回取回按现价重新核对',async sub=>{
    const [unit] = await pick(1);
    const prompts = [];
    let picker;
    const d = await open(sub,manager,{query:{unitId:unit.unitId},
      platform:{...settings(prompts),chooseMedia(options){picker=options;}}});
    const p = d.page;
    const warn = prompts.at(-1);
    assert.match(warn,/先挂单/);
    p.onToPay();
    p.onInput(tap({field:'remark'},'仅原单核对'));
    const job = p.onReceipts();
    assert.match(prompts.at(-1),/上传/);
    picker.fail({errMsg:'chooseMedia:fail cancel'});
    await job;
    assert.equal(prompts.at(-1),warn);
    p.onBackToPick();
    const bar = tabs(d,'pos');
    const modal = await confirm(d,()=>bar.onTap(tap({key:'inventory'})),false);
    assert.match(modal.content,/备注/);
    assert.equal(d.navigation.length,0);
    assert.equal(p.data.cart.length,1);
    await confirm(d,()=>Promise.all([bar.onTap(tap({key:'inventory'})),bar.onTap(tap({key:'dashboard'}))]));
    assert.equal(d.navigation.length,1);
    assert.equal(prompts.at(-1),'');
    const stock = await d.follow('packages/staff/inventory/list');
    await tabs(stock,'inventory').onTap(tap({key:'pos'}));
    const resumed = await stock.follow('packages/staff/pos/index');
    const q = resumed.page;
    assert.equal(q.data.holds.length,1);
    assert.doesNotMatch(JSON.stringify(q.data),/仅原单核对/);
    await q.onRestore(tap({id:q.data.holds[0].id}));
    assert.equal(q.data.cart[0].id,unit.unitId);
    assert.equal(q.data.total,195.79);
    assert.equal(prompts.at(-1),warn);
    q.onRemove(tap({id:unit.unitId}));
    assert.equal(prompts.at(-1),'');
  });

  await t.test('上传结束只恢复发起页的表单保护，不能关闭当前页提醒，角色撤销后旧回调失效',async sub=>{
    const prompts = [];
    let chooser;
    const d = await openPage(sub,{app,call,token:boss.token,route:'packages/staff/purchase/edit',
      platform:{...settings(prompts),chooseMedia(options){chooser=options;}}});
    const p = d.page;
    p.onInput(tap({field:'remark'},'交货前需要确认'));
    assert.match(prompts.at(-1),/采购单/);
    p.onInput(tap({field:'remark'},''));
    assert.equal(prompts.at(-1),'');
    p.onInput(tap({field:'freight'},'30'));
    const warning = prompts.at(-1);
    const media = d.load('utils/media');
    const job = media.pickAndUpload({count:1,purpose:'unit'});
    assert.match(prompts.at(-1),/上传/);
    p.onChooseSupplier();
    const detail = await d.follow('packages/staff/suppliers/index');
    detail.page.$warnOnLeave('正在修改资料');
    chooser.success({tempFiles:[]});
    await job;
    assert.equal(prompts.at(-1),'正在修改资料');
    detail.page.$back();
    await d.follow('packages/staff/purchase/edit');
    assert.equal(prompts.at(-1),warning);
    const upload = media.pickAndUpload({count:1,purpose:'receipt'});
    d.load('utils/events').emit('auth:changed',null,'logout');
    assert.ok(p.data.accessBlocked);
    assert.equal(prompts.at(-1),'');
    chooser.success({tempFiles:[]});
    await upload;
    assert.equal(prompts.at(-1),'');
  });
};

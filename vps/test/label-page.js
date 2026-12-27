const assert=require('node:assert/strict');
const {openPage,tap}=require('./page-driver');
const {randomUUID}=require('node:crypto');
const sharp=require('sharp');
const dir='packages/staff/inventory/';

async function confirm(d,fn,yes=true) {
  const promise=fn();
  await d.idle();
  const modal=d.confirm(yes);
  await promise;
  await d.idle();
  return modal;
}
function lose(d,path) {
  const request=d.wx.request;
  d.wx.request=opts=>request(opts.method!=='GET' && opts.url.endsWith(path)?{
    ...opts,success:reply=>reply.statusCode===200?opts.fail({errMsg:'request:fail timeout'}):opts.success(reply)
  }:opts);
  return ()=>{d.wx.request=request;};
}

// 这里只检查页面状态和文件生命周期。点阵精度由 label-layout.test.js 单独核对。
async function host() {
  const files=new Map(),opened=[];
  const jpeg=await sharp({create:{width:720,height:480,channels:3,background:'white'}}).jpeg().toBuffer();
  const platform={
    env:{USER_DATA_PATH:'wxfile://usr'},
    createOffscreenCanvas:()=>({
      getContext:()=>({fillRect(){},fillText(){},measureText(value){return {width:String(value).length*14};}}),
      toDataURL:type=>type==='image/jpeg'?'data:image/jpeg;base64,'+jpeg.toString('base64'):'data:image/png;base64,cGljdHVyZQ=='
    }),
    base64ToArrayBuffer:data=>Uint8Array.from(Buffer.from(data,'base64')).buffer,
    getFileSystemManager:()=>({
      writeFile({filePath,data,success}) {files.set(filePath,Buffer.from(data));success();},
      unlink({filePath}) {files.delete(filePath);}
    }),
    openDocument({filePath,showMenu,fileType,success}){
      assert.equal(showMenu,true);
      assert.equal(fileType,'pdf');
      opened.push(files.get(filePath).toString('latin1'));
      success();
    }
  };
  return {files,opened,platform};
}

module.exports=async(t,{app,call,boss,warehouse,owner,ids,read,count,sign,publish})=>{
  const open=(test,route,options={})=>openPage(test,{app,call,token:boss.token,route:dir+route,...options});
  const id=ids.at(-1);
  const writes=d=>d.requests.filter(r=>r.url.endsWith('labels/export'));
  await t.test('标签样式可点选、换位、撤销，三方合并字号和前缀，丢回执后发布记录只增一版',async test=>{
    const {platform}=await host();
    const d=await open(test,'label-template',{platform,query:{unitId:id}});
    const p=d.page;
    const original=await read();
    assert.ok(p.data.sheet.src,p.data.sheet.error);
    assert.equal(p.data.screen,'work');
    assert.ok(p.data.count);
    p.onSelect(tap({row:0}));
    assert.equal(p.data.tab,'cell');
    assert.equal(p.data.cell.align,'left');
    p.onPosition(tap({key:'right'}));
    assert.equal(p.data.cell.align,'right');
    assert.deepEqual(p.data.columns.map(c=>c.summary),['保修（官保优先）','添加内容','型号']);
    p.onColumn(tap({key:'center'}));
    assert.equal(p.data.cell.align,'center');
    await p.onPreview();
    assert.match(p.data.error,/空格子/);
    p.onField(tap({key:'text'}));
    p.onText(tap({},'取'));
    p.onText(tap({},'取件'));
    p.onUndo();
    assert.equal(p.data.cell.text,'');
    p.onRedo();
    assert.equal(p.data.cell.text,'取件');
    p.onDropCell();
    assert.equal(p.data.row.cells.length,2);
    p.onPreset(tap({key:'stock'}));
    p.onSelect(tap({row:3}));
    p.onBarcode(tap({},false));
    assert.equal(p.data.row.showText,false);
    p.onMove(tap({index:3,delta:-1}));
    assert.equal(p.data.active,2);
    p.onDelete(tap({index:2}));
    assert.equal(p.data.hasBarcode,false);
    p.onAdd(tap({key:'barcode'}));
    assert.equal(p.data.hasBarcode,true);
    p.onUndo();
    p.onRedo();
    p.onPreset(tap({key:'retail'}));
    p.onFont(tap({key:'large'}));
    p.onSaveDraft();
    const draft=d.storage.get(p.draftKey());
    assert.ok(draft);
    assert.doesNotMatch(JSON.stringify(draft),/unitId|imei1|serialNo|data:image/);
    const changed={...original.config,prefixes:{...original.config.prefixes,battery:'健康度'},fontSize:'standard'};
    await publish(await sign({version:original.version,config:changed}));
    await p.onPreview();
    assert.equal(p.data.stale,true);
    assert.equal(p.data.screen,'work');
    await p.onRefresh();
    if (p.data.screen==='conflict') {
      assert.equal(p.data.unresolved,1);
      p.onChoice(tap({id:'font',choice:'local'}));
      p.onCombine();
    }
    assert.equal(p.state.fontSize,'large');
    assert.equal(p.state.prefixes.battery,'健康度');
    const live=(await read()).version;
    await p.onPreview();
    assert.equal(p.data.review.prices,'零售价');
    p.onSide(tap({key:'prev'}));
    assert.equal(p.data.side,'prev');
    p.onSide(tap({key:'next'}));
    await confirm(d,()=>p.onPublish(),false);
    assert.equal((await read()).version,live);
    const undo=lose(d,'/label-template');
    await confirm(d,()=>Promise.all([p.onPublish(),p.onPublish()]));
    assert.ok(p.data.pending);
    undo();
    await p.onResolve();
    await d.idle();
    assert.equal(p.data.version,live+1);
    assert.equal(p.data.dirty,false);
    assert.equal((await read()).version,live+1);
    await p.onHistory();
    assert.equal(p.data.history[0].version,live+1);
    await confirm(d,()=>p.onRestore(tap({version:live})));
    assert.equal(p.data.dirty,true);
    assert.equal((await read()).version,live+1);
    const limited=await open(test,'label-template',{platform,token:warehouse.token});
    assert.equal(limited.page.data.allowed,false);
    assert.equal(limited.requests.some(r=>r.url.includes('label-template')),false);
  });

  await t.test('库存跨页选择与补选，遮挡锁住导出，丢回执只查原请求，返回文档后清除文件',async test=>{
    const {platform,files,opened}=await host();
    const list=await open(test,'list');
    await list.page.onStartLabel();
    const items=list.page.data.list.slice(0,5);
    for (let index=items.length-1;index>=0;index--) list.page.onItemTap(tap({index}));
    list.page.onConfirmPick();
    assert.match(list.navigation.at(-1),/inventory\/label\?batch=1$/);
    const children=[];
    const d=await open(test,'label',{platform,query:{batch:'1'},parents:[list.page],children,storage:list.storage,privacy:true});
    const p=d.page;
    assert.equal(p.data.count,5);
    assert.deepEqual(Array.from(p.ids),items.map(r=>r.id).reverse());
    assert.doesNotMatch(JSON.stringify(p.data),/"imei1":|"serialNo":|"qrcodeText":|"labels":/);
    await p.onPrint();
    assert.equal(d.modals.length,0);
    p.onAdd();
    p.onHide();
    assert.equal(p.data.sheet,null);
    const q=await open(test,'list',{parents:[list.page,p],events:d.load('utils/events'),storage:list.storage,query:{pick:'label'}});
    children.push(q.page);
    assert.equal(q.page.data.pick.limit,45);
    assert.equal(Object.keys(q.page.data.excluded).length,5);
    q.page.onItemTap(tap({index:0}));
    assert.equal(q.page.data.selectedCount,0);
    q.page.onItemTap(tap({index:6}));
    q.page.onConfirmPick();
    children.pop();
    await p.onShow();
    assert.equal(p.data.count,6);
    assert.equal(p.data.index,5);
    p.onPrivacy();
    p.onDpi(tap({dpi:300}));
    const first=p.ids[0];
    await p.onPosition(tap({index:0},4));
    assert.equal(p.data.index,4);
    assert.equal(p.plan.labels[4].unitId,first);
    await p.onRemove(tap({index:2}));
    assert.equal(p.data.expanded,true);
    assert.equal(p.plan.labels[3].unitId,first);
    assert.equal(p.data.count,5);
    assert.equal(p.data.dpi,300);
    assert.equal(p.data.report.errors,0,p.data.sheet.error);
    const was=await count();
    await confirm(d,()=>p.onPrint(),false);
    assert.equal(writes(d).length,0);
    const undo=lose(d,'/units/labels/export');
    const modal=await confirm(d,()=>Promise.all([p.onPrint(),p.onPrint()]));
    assert.equal(modal.title,'导出设备标签');
    assert.equal(writes(d).length,1);
    assert.equal(p.data.pending.operation,'print');
    assert.doesNotMatch(JSON.stringify(p.data.pending),/unitIds|imei|labels":|plan|retail/);
    undo();
    p.onHide();
    const next=await open(test,'label',{storage:d.storage,platform});
    assert.equal(next.page.data.pending.operation,'print');
    await next.page.onResolve();
    assert.equal(next.page.data.retryFile,true);
    assert.equal(next.page.data.dpi,300);
    assert.equal(opened.length,0);
    await confirm(next,()=>next.page.onPrint());
    assert.equal(opened.length,1,next.page.data.error);
    assert.match(opened[0],/%PDF-1\.4/);
    assert.match(opened[0],/\/Count 5 /);
    assert.equal(next.page.data.retryFile,false);
    assert.equal(writes(next).length,0);
    assert.equal(await count(),was+5);
    assert.equal(files.size,1);
    next.page.onHide();
    await next.page.onShow();
    assert.equal(files.size,0);
  });

  await t.test('价格变化时阻止过期预览，文件打开失败允许查原单，内容变化后不再生成旧标签',async test=>{
    const {platform,opened,files}=await host();
    const d=await open(test,'label',{platform,query:{id}});
    const p=d.page;
    const was=await count();
    const change=()=>owner.query('UPDATE units SET retail=retail+1 WHERE id=$1',[id]);
    await change();
    await confirm(d,()=>p.onPrint());
    assert.equal(writes(d)[0].status,409);
    assert.equal(p.data.retryFile,false);
    assert.match(p.data.notice,/重新核对/);
    d.wx.openDocument=opts=>opts.fail({errMsg:'openDocument:fail'});
    await confirm(d,()=>p.onPrint());
    assert.equal(p.data.retryFile,true);
    assert.equal(files.size,0);
    assert.equal(await count(),was+1);
    await change();
    await confirm(d,()=>p.onPrint());
    assert.match(p.data.notice,/已变化/);
    assert.equal(p.data.retryFile,false);
    assert.equal(opened.length,0);
    assert.equal(await count(),was+1);
    const missing=await open(test,'label',{platform,query:{id:randomUUID()}});
    assert.ok(missing.page.data.error);
    assert.equal(missing.page.data.sheet,null);
  });
};

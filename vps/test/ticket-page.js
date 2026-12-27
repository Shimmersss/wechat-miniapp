const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {host}=require('./print-host');
const {openPage,tap}=require('./page-driver');
const {encodeTicket}=require('../../miniprogram/packages/staff/sales/ticket-code');

module.exports=async(t,{app,call,owner,session,manager,post,record,pick,sign,write})=>{
  const staff=await session({role:'sales'});
  const path=sale=>'/sales-orders/'+sale.id+'/ticket';
  const view=(sale,user=staff)=>call('GET',path(sale),{view:'work'},user.token);
  const check=(requestKey,user=staff)=>post('/sales/tickets/reconcile',{operation:'ticket',requestKey},user);
  const count=async sale=>(await owner.query("SELECT count(*)::int n FROM audit_logs WHERE action='导出销售小票' AND object_id=$1",[sale.id])).rows[0].n;
  const order=async(n=2)=>{
    const items=await pick(n);
    items[0].price='190.03';
    return write({...await sign({items,payMethod:'现金',remark:'内部核对信息'}),priceReason:'确认改价'});
  };
  const refund=async(sale,kind='adjustment',amount=3.50)=>{
    const itemId=(await record(sale)).items[0].id;
    const data={kind,items:[{itemId,amount}]};
    const url='/sales-orders/'+sale.id+'/refund';
    const {reviewVersion}=await post(url+'/preview',data);
    return post(url,{...data,reviewVersion,confirmed:true,requestKey:randomUUID(),reason:'线下退款完成'});
  };
  const command=plan=>({
    confirmed:true,requestKey:randomUUID(),reason:'导出销售小票',reviewVersion:plan.reviewVersion,
    width:58,dpi:203,refundCount:plan.refundCount
  });
  const open=(test,sale,platform,extra={})=>openPage(test,{app,call,token:staff.token,platform,
    route:'packages/staff/sales/ticket',query:{id:sale.id},...extra});
  async function print(d,yes=true) {
    const task=d.page.onPrint();
    const modal=d.confirm(yes);
    await task;
    await d.idle();
    return modal;
  }

  await t.test('顾客联保留售价顺序和两类退款，重复登记只审计一次，核对到期或退款后不交付旧文件',async()=>{
    const sale=await order();
    const ticket=await view(sale);
    assert.equal(ticket.items[0].price,190.03);
    assert.equal(ticket.items[1].price,195.79);
    assert.doesNotMatch(JSON.stringify(ticket),/内部核对|phone|agent|customer|cost|profit|unitId|seller|channel|serial|imei/i);
    const body=command(ticket);
    const submit=(p=body,user=staff,status)=>post(path(sale),p,user,status);
    await submit({...body,confirmed:false},staff,400);
    await submit({...body,netAmount:0},staff,400);
    await submit({...body,dpi:100},staff,400);
    await submit(body,manager,409);
    const [first,retry]=await Promise.all([submit(),submit()]);
    assert.deepEqual(first,retry);
    assert.deepEqual(first.plan,ticket);
    assert.equal(await count(sale),1);
    assert.equal((await check(body.requestKey,manager)).state,'closed');
    assert.deepEqual(await check(body.requestKey),first);
    await submit({...body,width:80},staff,409);
    const absent=command(ticket);
    assert.equal((await check(absent.requestKey)).state,'closed');
    await submit(absent,staff,409);
    await refund(sale);
    await submit(command(ticket),staff,409);
    const stale=await check(body.requestKey);
    assert.equal(stale.outdated,true);
    assert.equal(stale.plan,undefined);
    assert.equal((await submit()).outdated,true);
    await refund(sale,'return',185);
    const final=await view(sale);
    const item=final.items[0];
    assert.deepEqual([item.returned,item.returnAmount,item.adjustment,item.refunded],[true,185,3.50,188.50]);
    assert.equal(final.refundCount,2);
    assert.equal(final.netAmount,197.32);
    const next=command(final);
    assert.deepEqual((await submit(next)).plan,final);
    await owner.query("UPDATE sales_ticket_commands SET created_at=now()-interval '16 minutes' WHERE request_key=$1",[next.requestKey]);
    assert.equal((await check(next.requestKey)).outdated,true);
    assert.equal(await count(sale),2);
    const legacy=await call('GET',path(sale),{},staff.token);
    assert.equal(legacy.reviewVersion,undefined);
    assert.equal(legacy.items[0].refunded,188.50);
  });

  await t.test('小票预览分页、遮挡和二次确认，查回原导出后才生成，返回页面移除 PDF，扫码直达原单',async test=>{
    const sale=await order(13);
    const {platform,files,opened}=await host();
    const d=await open(test,sale,platform,{privacy:true});
    const p=d.page;
    assert.equal(p.data.sheet,null);
    await p.onPrint();
    assert.equal(d.modals.length,0);
    p.onPrivacy();
    assert.ok(p.data.sheet.src);
    assert.ok(p.data.count>1);
    p.onPage(tap({index:1}));
    assert.equal(p.data.index,1);
    p.onSetting(tap({key:'width',value:'80'}));
    p.onSetting(tap({key:'dpi',value:'300'}));
    assert.equal(p.data.sheet.width,80);
    await print(d,false);
    assert.equal(await count(sale),0);
    const ask=p.onPrint();
    p.onHide();
    d.confirm();
    await ask;
    await p.onShow();
    assert.equal(await count(sale),0);
    const request=d.wx.request;
    d.wx.request=opt=>request(opt.method==='POST' && opt.url.endsWith(path(sale))?{...opt,success:()=>opt.fail({errMsg:'timeout'})}:opt);
    const modal=await print(d);
    assert.match(modal.content,/80 毫米，300 DPI/);
    assert.equal(p.data.pending.operation,'ticket');
    assert.equal(p.data.pending.id,sale.id);
    assert.doesNotMatch(JSON.stringify(p.data.pending),/price|amount|顾客|phone/);
    assert.equal(files.size,0);
    const list=d.load('utils/dashboard-todos').withDrafts([],p.data.user);
    assert.ok(list.some(item=>item.key==='pendingTicket' && item.url.endsWith('?id='+sale.id)));
    p.onHide();
    const reopen=await open(test,sale,platform,{storage:d.storage});
    const q=reopen.page;
    assert.equal(q.data.sheet,null);
    await q.onResolve();
    assert.equal(q.data.retryFile,true);
    assert.equal(q.data.width,80);
    assert.equal(opened.length,0);
    await print(reopen);
    assert.equal(opened.length,1);
    assert.match(opened[0],/^%PDF-1\.4/);
    assert.match(opened[0],/ re\nf\n/);
    assert.equal(files.size,1);
    assert.equal(await count(sale),1);
    assert.equal(reopen.requests.filter(r=>r.method==='POST' && r.url.endsWith(path(sale))).length,0);
    q.onHide();
    await q.onShow();
    assert.equal(files.size,0);
    const barcode=encodeTicket(sale.no);
    for (const route of ['packages/staff/pos/index','packages/staff/sales/list']) {
      const scanner=await openPage(test,{app,call,token:staff.token,route,platform:{scanCode:o=>o.success({result:barcode})}});
      await scanner.page.onScan();
      assert.equal(scanner.navigation.at(-1),'/packages/staff/sales/detail?id='+sale.id);
      assert.equal(scanner.requests.filter(r=>r.url.endsWith('/sales/scan')).length,0);
    }
  });

  await t.test('确认前或文档写入后发生新退款会拦下旧票，文件打开失败后按原登记继续生成',async test=>{
    const sale=await order();
    const {platform,files,opened}=await host();
    const d=await open(test,sale,platform);
    const p=d.page;
    const task=p.onPrint();
    await refund(sale);
    d.confirm();
    await task;
    await d.idle();
    assert.equal(await count(sale),0);
    assert.equal(p.data.summary.refundCount,1);
    assert.equal(p.data.retryFile,false);
    const fs=d.wx.getFileSystemManager;
    const write=fs().writeFile;
    d.wx.getFileSystemManager=()=>({...fs(),writeFile(options) {
      write({...options,success:()=>refund(sale).then(options.success,options.fail)});
    }});
    await print(d);
    assert.equal(p.data.summary.refundCount,2);
    assert.equal(files.size,0);
    assert.equal(opened.length,0);
    assert.match(p.data.notice,/退款有更新/);
    d.wx.getFileSystemManager=fs;
    const document=d.wx.openDocument;
    d.wx.openDocument=opts=>opts.fail({errMsg:'openDocument:fail'});
    await print(d);
    assert.equal(files.size,0);
    assert.equal(p.data.retryFile,true);
    const before=await count(sale);
    d.wx.openDocument=document;
    await print(d);
    assert.equal(await count(sale),before);
    assert.equal(opened.length,1);
    assert.equal(files.size,1);
    p.onUnload();
    assert.equal(files.size,0);
  });
};

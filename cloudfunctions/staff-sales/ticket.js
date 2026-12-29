const {rpc,fail}=require('./shared/gateway');
const {prepare}=require('./shared/stock-input');
const {confirmed,only}=require('./work');

// 老版本的顾客联不携带员工绑定的导出版本或新版条码参数。
function legacy({no,soldAt,payMethod,amount,refundAmount,netAmount,refundCount,items}) {
  return {no,soldAt,payMethod,amount,refundAmount,netAmount,...(refundCount!==undefined?{refundCount}:{}),
    items:items.map(({name,spec,price,refunded,returned})=>({name,spec,price,refunded,returned}))};
}

module.exports=async function ticket(action,ctx,user) {
  const {data,requestId:req}=ctx;
  const {p}=prepare('sales.get',{},ctx.params,user);
  const run=(mode_v,d)=>rpc('api_sales_ticket_work',{mode_v,d,oid:p.id||null,usr:user,req});
  if (action==='sales.ticketPreview') {
    only(data,['view']);
    if (data.view!==undefined && data.view!=='work') fail(400,'小票预览参数无效');
    const plan=await run('preview',{});
    return data.view==='work'?plan:legacy(plan);
  }
  if (action==='sales.ticketCheck') {
    only(data,['operation','requestKey']);
    if (data.operation!=='ticket' || typeof data.requestKey!=='string' || !/^[a-zA-Z0-9_-]{10,80}$/.test(data.requestKey))
      fail(400,'请使用原小票核对编号');
    return run('reconcile',{requestKey:data.requestKey});
  }
  const {width,refundCount,reason}=data;
  const current=['confirmed','requestKey','reviewVersion','dpi'].some(k=>data[k]!==undefined);
  if (!current) {
    const {d}=prepare(action,data,p,user);
    return legacy(await rpc('api_sales_ticket',{p_id:p.id,p_data:d,p_user:user,p_request_id:req}));
  }
  only(data,['width','refundCount','reason','confirmed','requestKey','reviewVersion','dpi']);
  if (![203,300].includes(data.dpi)) fail(400,'请核对打印机分辨率');
  const {d}=prepare(action,{width,refundCount,reason},p,user);
  return run('submit',{...d,...confirmed(data),dpi:data.dpi});
};

const {fail,rpc}=require('./shared/gateway');
const {prepare,money,text}=require('./shared/stock-input');

function only(data,keys) {
  if (!data || typeof data!=='object' || Array.isArray(data) || Object.keys(data).some(k=>!keys.includes(k)))
    fail(400,'销售参数无效');
}
function confirmed(data) {
  if (data.confirmed!==true || typeof data.reviewVersion!=='string' || !/^[a-f0-9]{32}$/.test(data.reviewVersion))
    fail(400,'请核对后再确认');
  const requestKey=text(data.requestKey,'核对编号',80);
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(requestKey)) fail(400,'核对编号无效');
  return {requestKey,confirmed:true,reviewVersion:data.reviewVersion};
}
async function run(action,ctx,user) {
  const record=action==='sales.record' || action==='sales.contact';
  const {p}=prepare('sales.get',{},ctx.params,user);
  if (action==='sales.scan' || action==='sales.match') {
    only(ctx.data,['codes']);
    const values=ctx.data.codes;
    if (!Array.isArray(values) || !values.length || values.length>100) fail(400,'每次请提供 1 至 100 个编号');
    const codes=values.map(v=>text(v,'设备标识',40));
    return rpc('api_sales_scan',{oid:action==='sales.scan'?null:p.id,codes,usr:user});
  }
  if (record) {
    only(ctx.data,[]);
    return rpc('api_sales_record',{oid:p.id,mode_v:action.split('.')[1],usr:user});
  }
  const data=ctx.data;
  const submit=action==='sales.refund';
  only(data,['kind','items',...(submit?['reason','confirmed','requestKey','reviewVersion']:[])]);
  if (!['return','adjustment'].includes(data.kind)) fail(400,'请选择退款方式');
  const fields=submit?{...confirmed(data),reason:text(data.reason,'退款原因',500)}:{};
  // 预览与提交共用明细校验，始终按标准 UUID 比较重复行。
  const {d}=prepare('sales.refund',{...data,requestKey:'preview',reason:'核对退款'},p,user);
  const items=d.items.map(item=>{
    only(item,['itemId','amount']);
    return {itemId:item.itemId,...(item.amount!==undefined?{amount:money(item.amount)}:{})};
  });
  return rpc('api_sales_refund_work',{oid:p.id,mode_v:submit?'submit':'preview',
    d:{kind:d.kind,items,...fields},usr:user,req:ctx.requestId});
}
module.exports={run,confirmed,only};

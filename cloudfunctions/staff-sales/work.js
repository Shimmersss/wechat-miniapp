const {fail,rpc}=require('./shared/gateway');
const {prepare,money,text,integer}=require('./shared/stock-input');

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
function id(value,label) {
  const result=text(value,label,36).toLowerCase();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(result)) fail(400,label+'无效');
  return result;
}

function checkout(action,ctx,user) {
  const submit=action==='sales.create';
  const data=ctx.data;
  only(data,['items','payMethod','customer','phone','remark','customerRequestId','receipts',
    ...(submit?['priceReason','paymentConfirmed','requestKey','reviewVersion','confirmed']:[])]);
  if (!['微信','支付宝','现金','银行卡','分期'].includes(data.payMethod)) fail(400,'收款方式无效');
  if (submit && data.paymentConfirmed!==true) fail(400,'请先核实收款');
  const {d:validated}=prepare('sales.quote',{items:data.items},{},user);
  // 兼容版按设备 ID 排序。新版的核对、成交及后续打印用员工实际选机次序。
  const normal=new Map(validated.items.map(item=>[item.unitId,item]));
  const items=data.items.map(x=>{
    only(x,['unitId','priceVersion','channel','price']);
    const item=normal.get(id(x.unitId,'设备编号'));
    if (item.price!==undefined) item.price=money(item.price);
    item.priceVersion=integer(item.priceVersion,'价格版本',1,2147483647);
    return item;
  });
  const payload={items,payMethod:data.payMethod};
  for (const [field,label,max] of [['customer','顾客',100],['phone','电话',30],['remark','备注',1000]]) {
    if (data[field]!==undefined) payload[field]=text(data[field],label,max,true);
  }
  if (data.customerRequestId!==undefined) payload.customerRequestId=id(data.customerRequestId,'意向编号');
  if (data.receipts!==undefined) {
    if (!Array.isArray(data.receipts)||data.receipts.length>9) fail(400,'收款凭证最多 9 张');
    payload.receipts=data.receipts.map(row=>{
      only(row,['fileId']);
      return {fileId:id(row.fileId,'凭证编号')};
    });
  }
  if (submit) {
    Object.assign(payload,confirmed(data),{paymentConfirmed:true});
    if (data.priceReason!==undefined) payload.priceReason=text(data.priceReason,'成交改价原因',500);
  }
  return rpc('api_sales_checkout',{mode_v:submit?'submit':'preview',d:payload,usr:user,req:ctx.requestId});
}
module.exports={run,confirmed,only,checkout};

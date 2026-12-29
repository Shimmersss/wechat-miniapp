const {storeTime,money}=require('../../../utils/format');
const {unitCode,serialValue}=require('../../../utils/scan');

const channels={retail:'零售',wholesale:'批发',agent:'代理'};
const blocked={returned:'已退货',resold:'已再次售出，请查看新销售单',restocked:'设备已离开本次销售，不能在此单退款'};
const effects={reverse:'冲回未转账收益',offset:'已转账，登记后续抵扣',related:'同步处理代理收益'};
const reasons={
  ambiguous:'同一标识匹配多台，请扫设备标签',
  missing:'本单没有这台设备',
  unavailable:'设备当前不可选'
};
const tabs=[
  {key:'items',label:'设备'},{key:'events',label:'收退款'},
  {key:'proofs',label:'凭证'},{key:'info',label:'单据信息'}
];
function decorate(record) {
  const info=record.items.map(row=>({...row,...(row.change?{changeValue:Math.abs(row.change)}:{}),
    channelName:channels[row.channel] || '其他',blockText:blocked[row.blocked] || ''}));
  const items=new Map(info.map(item=>[item.id,item]));
  const refunds=record.refunds.map(r=>({...r,
    kindName:r.kind==='return'?'退货退款':'退差价',timeText:storeTime(r.time,'YYYY-MM-DD HH:mm:ss'),
    lines:r.lines.map(line=>({...line,name:items.get(line.itemId)?.name || '设备'}))
  }));
  return {...record,items:info,refunds,time:storeTime(record.createdAt),
    wide:[record.amount,record.refundAmount,record.profit].some(v=>Math.abs(v)>999999),
    receipts:record.receipts.map(row=>({...row,time:storeTime(row.addedAt)})),
    tabs:tabs.map((tab,i)=>({...tab,count:[info.length,refunds.length+1,record.receipts.length,0][i]}))
  };
}

function select(items,kind) {
  const rows=items.map(row=>({...row,enabled:row.returnable && (kind==='return' || row.remaining>0)}));
  const enabled=rows.filter(row=>row.enabled);
  const picked=enabled.filter(row=>row.selected).length;
  return {items:rows,picked,available:enabled.length,all:picked>0 && picked===enabled.length,kind};
}

function editor(record,id,previous) {
  const kind=previous?.kind || 'return';
  const before=new Map((previous?.items || []).map(item=>[item.id,item]));
  return select(record.items.filter(row=>row.returnable).map(row=>{
    const old=before.get(row.id);
    const keep=old && (kind==='return' || row.remaining>0);
    return {id:row.id,position:row.position,name:row.name,spec:row.spec,imeiMasked:row.imeiMasked,serialMasked:row.serialMasked,
      returnable:true,remaining:row.remaining,selected:keep?old.selected:row.id===id,
      amount:keep?old.amount:'',changed:!!old && old.remaining!==row.remaining};
  }),kind);
}

function refundInput(form) {
  const items=[];
  const adjustment=form.kind==='adjustment';
  for (const row of form.items) {
    if (!row.selected || !row.enabled) continue;
    const value=row.amount.trim();
    if (!value && !adjustment) {items.push({itemId:row.id});continue;}
    if (!/^\d{1,12}(\.\d{1,2})?$/.test(value) || Number(value)>row.remaining || (adjustment && Number(value)===0))
      throw Error('第 '+row.position+' 台请填写'+(adjustment?'大于 0 且':'')+'不超过 ¥'+money(row.remaining,2)+' 的金额');
    items.push({itemId:row.id,amount:value});
  }
  if (!items.length) throw Error('请选择退款设备');
  return {kind:form.kind,items};
}

function review(record,plan) {
  const byId=new Map(record.items.map(row=>[row.id,row]));
  let balanceChanged=false;
  const items=plan.items.map(item=>{
    const row=byId.get(item.itemId);
    if (!row) throw Error('退款明细有变化，请重新读取销售单');
    if (row.remaining!==item.remaining) balanceChanged=true;
    return {...item,name:row.name,spec:row.spec,imeiMasked:row.imeiMasked,serialMasked:row.serialMasked,effectText:effects[item.effect] || ''};
  });
  return {...plan,items,balanceChanged:balanceChanged || plan.before!==record.netAmount || plan.refundCount!==record.refunds.length};
}
function refundPrompt(plan) {
  const back=plan.kind==='return';
  return '共 '+plan.items.length+' 台，实际退款 ¥'+money(plan.total,2)+'。'+
    (back?'收回的设备进入复检。':'只退差价，设备仍为已售。')+
    (plan.retained?'退货后保留 ¥'+money(plan.retained,2)+'，不能再从本单退回。':'')+
    '请核实线下已退款，系统只登记账目。';
}

function code(value) {
  const raw=String(value || '').trim().normalize('NFKC');
  const result=unitCode(raw);
  return result===raw?serialValue(raw):result;
}

module.exports={decorate,editor,select,refundInput,review,refundPrompt,code,reasons};

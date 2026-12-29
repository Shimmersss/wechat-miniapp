const { carrier, validTracking, validId } = require('./common');
const { storeTime } = require('../../../utils/format');

const LIMIT = 50;
const labels = {
  waiting:'未核对', ready:'可签收', choose:'选承运商', missing:'未找到',
  duplicate:'重复', signed:'已签收', unavailable:'暂不可签', changed:'关联已变'
};
function parse(text, free) {
  const list = String(text||'').normalize('NFKC').toUpperCase().split(/[\s,;、]+/).filter(Boolean);
  if (!list.length) throw Error('请填入运单号');
  if (list.length>free) throw Error('本批还可添加 '+free+' 件，请分批录入');
  const bad=list.findIndex(code=>!validTracking(code));
  if (bad!==-1) throw Error('第 '+(bad+1)+' 个运单号无效，请填写 8～40 位字母或数字');
  return list;
}
function draft({key,trackingNo,choice='',note='',photo=null,attachmentId=''}) {
  return {key,trackingNo,choice,note,photo,attachmentId,state:'waiting',label:labels.waiting};
}
function input(row,save=false) {
  const result={trackingNo:row.trackingNo};
  if (row.choice) result.carrier=row.choice;
  if (save) {
    if (row.state!=='ready' || row.attachmentId && row.attachmentId!==row.id) throw Error('包裹信息已变，请重新核对');
    if (row.note) result.note=row.note;
    if (row.photo) result.receiptFileId=row.photo.fileId;
  }
  return result;
}
function decorate(item,row,i) {
  if (!item || item.position!==i+1 || item.trackingNo?.toUpperCase()!==row.trackingNo ||
      !Object.prototype.hasOwnProperty.call(labels,item.state) ||
      (item.state==='ready' && !(validId(item.id) && validId(item.poId) && item.poNo && item.carrier)))
    throw Error('核对结果不完整，请重新核对');
  const state=row.attachmentId && item.id!==row.attachmentId?'changed':item.state;
  const reason={
    missing:'未匹配到采购单。请检查号码或先绑定运单。',
    duplicate:'与第 '+item.first+' 件重复，只能签收一次。',
    signed:'已于 '+storeTime(item.signedAt,'MM-DD HH:mm')+' 登记签收。',
    unavailable:'这件包裹已不在途中。',
    changed:'包裹关联已变，凭证不会转用。请移除后重新扫描。',
    choose:'多个承运商使用此号码，请按面单选择。'
  };
  return {...draft(row), position:item.position, id:item.id||'', poId:item.poId||'', poNo:item.poNo||'',
    carrier:item.carrier?carrier(item.carrier):'',model:item.model||'',qty:item.qty||0, date:item.expectedAt||'',
    options:(item.options||[]).map(x=>({...x,name:carrier(x.carrier)})),
    state, label:labels[state], explanation:reason[state]||''};
}
function summarize(rows,filter='all') {
  const ready=rows.filter(x=>x.state==='ready');
  const blocked=rows.length-ready.length;
  if (!blocked && filter==='issues') filter='all';
  if (!ready.length && filter==='ready') filter='all';
  return {rows,filter,ready:ready.length,blocked,orders:new Set(ready.map(x=>x.poId)).size,
    proofs:ready.filter(x=>x.photo).length,notes:ready.filter(x=>x.note).length};
}
function checked(list,plan,filter) {
  if (!Array.isArray(plan?.list) || plan.total!==list.length || plan.list.length!==list.length)
    throw Error('运单明细不完整，请重新核对');
  const rows=list.map((x,i)=>decorate(plan.list[i],x,i));
  const result=summarize(rows,filter);
  if (!result.blocked && (!/^[a-f0-9]{64}$/.test(plan.reviewVersion||'') ||
      result.ready!==plan.ready || result.orders!==plan.orders || new Set(rows.map(r=>r.id)).size!==list.length))
    throw Error('签收清单未能核对，请稍后重试');
  return {...result, reviewVersion:result.blocked?'':plan.reviewVersion};
}
function byOrder(rows) {
  const groups=new Map();
  for (const row of rows) {
    if (!groups.has(row.poId)) groups.set(row.poId,{poId:row.poId,no:row.poNo,qty:row.qty,model:row.model,rows:[]});
    groups.get(row.poId).rows.push({ key:row.key,carrier:row.carrier,trackingNo:row.trackingNo,photo:!!row.photo,note:row.note });
  }
  return Array.from(groups.values());
}
module.exports={LIMIT,parse,draft,input,checked,summarize,byOrder};

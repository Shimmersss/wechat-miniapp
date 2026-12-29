const config = require('../config/index');
const events = require('./events');
const { storeTime } = require('./format');
const { isStaff,can,accessKey } = require('./permission');
const { PERM } = require('../constants/roles');
const validId = id => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
const api = require('../api/index');
const names = {
  create:'新建采购单',update:'更新采购单',accept:'到货验收',reinspect:'异常复验',
  bind:'绑定运单',receive:'登记签收',void:'删除采购单',return:'异常退货',dispute:'登记争议',batchReceive:'批量签收'
};
function group(kind) {
  if (kind==='batchReceive') return 'parcels';
  if (['create','update'].includes(kind)) return 'order';
  return ['accept','reinspect'].includes(kind) ? 'receipt' : 'handling';
}
let counter = 0;
function keyFor(user,kind) {
  if (!user?.id || !isStaff(user) || !Object.keys(names).includes(kind)) return '';
  if (group(kind)==='order' && !(can(user,PERM.PURCHASE_MANAGE) && can(user,PERM.SUPPLIER_VIEW) && user.visibleFields?.includes('supplier'))) return '';
  if (group(kind)==='receipt' && !can(user,PERM.ACCEPTANCE)) return '';
  if (['handling','parcels'].includes(group(kind)) && !can(user,[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE])) return '';
  return ['purchase_pending_v1',config.env,config.backend,config.gatewayBaseUrl,user.id,group(kind)].map(encodeURIComponent).join(':');
}
function read(user,kind) {
  const key = keyFor(user,kind), row = key && wx.getStorageSync(key);
  if (!row) return null;
  if (!Object.keys(names).includes(row.kind) || group(row.kind)!==group(kind) || !Number.isFinite(row.at) ||
    !/^[a-zA-Z0-9_-]{10,80}$/.test(row.requestKey||'') || (!['create','batchReceive'].includes(row.kind)&&!validId(row.poId))) {
    throw Error('本机核对信息不完整，请先核实采购记录');
  }
  return { ...row,label:names[row.kind],time:storeTime(row.at,'MM-DD HH:mm') };
}
function draftKey(user,poId) {
  const base=keyFor(user,'accept');
  return base && validId(poId) ? [base,'draft',encodeURIComponent(accessKey(user)),poId].join(':') : '';
}
function readDraft(user,poId) {
  const key=draftKey(user,poId);
  const draft=key && wx.getStorageSync(key);
  return draft && Number.isFinite(draft.at) && Array.isArray(draft.rows) && draft.rows.length<=100 ? draft : null;
}
function clearDraft(user,poId,at) {
  if (at && readDraft(user,poId)?.at===at) wx.removeStorageSync(draftKey(user,poId));
}
function begin(user,kind,poId='',draftAt=0) {
  const key=keyFor(user,kind);
  if (!key || wx.getStorageSync(config.storageKeys.user)?.id!==user.id) throw Error('当前账号不能提交，请重新登录');
  if (read(user,kind)) throw Error('还有一笔采购操作待核对');
  const at=Date.now();
  const requestKey=['po',at,++counter,Math.random().toString(36).slice(2),Math.random().toString(36).slice(2)].join('_');
  try {
    wx.setStorageSync(key,{kind,requestKey,at,poId,...(draftAt?{draftAt}:{})});
    const saved=read(user,kind);
    if (saved?.requestKey===requestKey) {
      events.emit('work:pending',user.id);
      return saved;
    }
  } catch (_) {}
  throw Error('无法保存核对编号，本次未提交，请检查存储空间');
}
function finish(user,row) {
  try {
    if (read(user,row.kind)?.requestKey===row.requestKey) wx.removeStorageSync(keyFor(user,row.kind));
    events.emit('work:pending',user.id);
    return !read(user,row.kind);
  } catch (_) { return false; }
}
function validResult(row,data) {
  if (!data) return false;
  if (group(row.kind)==='order') return validId(data.id) && (!row.poId || row.poId===data.id) && !!data.no && data.qty>0;
  if (row.kind==='batchReceive') {
    return data.kind===row.kind && Number.isInteger(data.signed) && data.signed>0 && data.signed<=50 &&
      Number.isInteger(data.proofs) && data.proofs>=0 && data.proofs<=data.signed && Array.isArray(data.orders) &&
      data.orders.every(x=>validId(x.poId) && x.no && Number.isInteger(x.signed) && x.signed>0) &&
      data.orders.reduce((n,x)=>n+x.signed,0)===data.signed;
  }
  if (data.poId!==row.poId) return false;
  if (group(row.kind)==='handling') {
    if (data.kind!==row.kind) return false;
    if (row.kind==='bind') return validId(data.id);
    if (row.kind==='receive') return data.received===true && validId(data.shipmentId);
    if (row.kind==='void') return data.deleted===true && data.id===row.poId;
    return data.resolved===true && validId(data.itemId);
  }
  if (row.kind==='reinspect') return data.resolved && validId(data.unitId);
  return validId(data.batchId) && Number.isInteger(data.accepted) && Number.isInteger(data.rejected) &&
    data.accepted+data.rejected>0 && data.unitIds?.length===data.accepted && data.unitIds.every(validId);
}
function complete(user,row,result) {
  if (!validResult(row,result)) throw Error('回执不完整，请核对原提交');
  if (row.kind==='accept') {
    try { clearDraft(user,row.poId,row.draftAt); } catch (_) {}
  }
  finish(user,row);
  events.emit('purchase:changed',{id:row.poId||result.id});
  if (group(row.kind)==='receipt' || ['return','void'].includes(row.kind)) events.emit('inventory:changed',result);
  return result;
}
async function check(user,row) {
  const result=await api.purchase.reconcile({kind:row.kind,requestKey:row.requestKey});
  if (result?.state==='committed') return complete(user,row,result);
  if (result?.state!=='closed') throw Error('暂时不能确认结果，请稍后核对');
  if (!finish(user,row)) throw Error('本机记录清除失败，请重新核对');
  return null;
}
async function submit(user,row,write) {
  try {
    const result=await write(row.requestKey);
    return complete(user,row,result);
  } catch(error) {
    // 超时或响应损坏时不判断成败，也不自动重发原表单。
    if ([400,403,404,409,413,422].includes(Number(error.code))) finish(user,row);
    throw error;
  }
}
module.exports = { read,begin,check,submit,group,validId,draftKey,readDraft,clearDraft };

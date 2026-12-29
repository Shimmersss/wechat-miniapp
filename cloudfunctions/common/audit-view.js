const { canSee } = require('./stock-view');
const { ROLE_LABELS, PERM, FIELD_LABELS } = require('./roles');

const titles={
  '维修处理:update':'更新维修资料', '维修处理:quote':'登记维修报价','维修处理:confirm':'确认维修报价',
  '维修处理:issue':'领用维修配件','维修处理:return_parts':'退回维修配件','维修处理:payment':'登记维修收支',
  '维修处理:transition':'变更维修状态','维修处理:close':'维修结单','借还:create':'创建借还单',
  '借还:return':'登记归还','借还:recheck':'借还设备复检','借还:close':'完结借还单',
  '调整角色权限与字段可见性':'调整岗位权限','调整员工资料或角色':'调整员工资料或岗位'
};
const title=action=>Object.prototype.hasOwnProperty.call(titles,action) ? titles[action] : action;

// 日志是多个业务的历史快照，新增字段默认不下发。原始用户编号、联系方式、串码、内部凭据和自定义字段值均不进入日志视图。
const numbers = new Set(['version','sessions','qty','quantity','count','accepted','rejected','expectedCount','scannedCount',
  'extraCount','changedCount','missingCount','warrantyDays','refundCount','width','position','total','size','viewDays','revision']);
const booleans = new Set(['active','wechatBound','inspectionConfirmed','receipt','costAccess','profitAccess','showInShop','sharePeer','shareAgent']);
const codes = new Set(['status','channel','kind','type','condition','resolution','result','payMethod','scope','identifierMode','carrier','action','target']);
const counts = { unitIds:'unitCount',fileIds:'fileCount',itemIds:'itemCount',tacs:'tacCount',blocks:'blockCount',brandOrder:'brandCount' };
const code = s => typeof s==='string' && /^[a-z][a-z_]{0,38}$/i.test(s);
const text = (s,max=120) => typeof s==='string' ? s.slice(0,max)
  .replace(/[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi,'[编号已隐藏]')
  .replace(/(?:\d[\s-]?){11,}/g,'[号码已隐藏]') : '';
const own = (v,k)=>Object.prototype.hasOwnProperty.call(v,k);

function grants(u,a) {
  const has=(...permissions)=>permissions.some(k=>u.permissions.includes(k));
  const staff=has('staff:manage');
  const sale=has('sales:create','sales:refund','stats:view');
  const inventory=has('inventory:view');
  const agent=has('agent:review','agent:settle');
  const supplier=canSee(u,'supplier') && has('supplier:view','purchase:manage');
  const permitted={
    sales:sale, stock:inventory, team:staff, supply:has('purchase:manage','acceptance:do') && (!a.action.includes('供应商') || supplier),
    settings:has('template:manage','label:print','inventory:view'), service:a.action.includes('借还') ? has('loan:manage') :
      has('repair:cash','repair:quote','repair:assign') || has('repair:handle') && !!a.document,
    contact:has('consult:manage'), agent, export:has('data:export'), other:false
  }[a.area];
  const amount=a.area==='agent' ? agent : a.area==='service' ? has('repair:cash') : a.area==='sales' && sale;
  const money = {
    retail:inventory, wholesale:inventory && canSee(u,'wholesalePrice'), agentBase:inventory && canSee(u,'agentBase'),
    cost:permitted && canSee(u,'cost'), profit:permitted && has('profit:view') && canSee(u,'profit'),
    markup:agent, markupMax:agent, defaultMarkupMax:agent, sharePrice:agent, amount, net:amount, debit:amount
  };
  return { permitted,staff,supplier,money,notes:permitted && canSee(u,'internalNote'),inventory };
}
function snapshot(source,a,rights) {
  if (source==null) return { value:null,restricted:false };
  const { staff,supplier,money,inventory,permitted,notes }=rights;
  if (Array.isArray(source) && a.action==='调整商城置顶') return { value:{pinCount:source.length},restricted:false };
  if (typeof source!=='object' || Array.isArray(source)) return {value:null,restricted:true};
  const out={};
  let restricted=false;
  for (const [key,val] of Object.entries(source)) {
    if (val==null) continue;
    if (key==='minimum' && a.action==='设置型号补货提醒' && inventory && Number.isSafeInteger(val)) out.minimum=val;
    else if (numbers.has(key) && Number.isSafeInteger(val)) out[key]=val;
    else if (booleans.has(key) && typeof val==='boolean') out[key]=val;
    else if (key==='payMethod' && permitted && ['微信','支付宝','现金','银行卡','分期'].includes(val)) out[key]=val;
    else if (codes.has(key) && code(val) && (key!=='payMethod' || permitted)) out[key]=val;
    else if (key==='statuses' && Array.isArray(val) && val.every(code)) out[key]=val;
    else if (key==='roleKey' && staff && typeof val==='string' && own(ROLE_LABELS,val)) out[key]=val;
    else if (own(money,key) && money[key] && Number.isFinite(val)) out[key]=val;
    else if (own(counts,key) && Array.isArray(val)) out[counts[key]]=val.length;
    else if (key==='rows' && Number.isSafeInteger(val)) out[key]=val;
    else if (key==='rows' && Array.isArray(val)) out.labelRows=val.length;
    else if (key==='shareFlags' && inventory && typeof val==='object') {
      for (const k of ['showInShop','sharePeer','shareAgent']) if (typeof val[k]==='boolean') out[k]=val[k];
    } else if (key==='permissions' && staff && Array.isArray(val)) out[key]=val.filter(k=>Object.values(PERM).includes(k));
    else if (key==='visibleFields' && staff && Array.isArray(val)) out[key]=val.filter(k=>typeof k==='string' && own(FIELD_LABELS,k));
    else if (key==='name' && (a.area==='team' && staff || a.action.includes('供应商') && supplier || a.area==='settings' && permitted)) out[key]=text(val);
    else if (key==='phoneTail' && staff && /^\d{4}$/.test(val)) out[key]=val;
    else if (['from','to','expiresAt','expectedAt'].includes(key) && typeof val==='string' && /^\d{4}-\d\d-\d\d/.test(val) && Number.isFinite(Date.parse(val))) out[key]=val;
    else if (['modelName','categoryLabel','label','brand','series'].includes(key) && permitted) out[key]=text(val);
    else if (['customerDesc','peerDesc'].includes(key) && inventory || key==='internalNote' && notes) out[key]=text(val,500);
    else if (key==='rules' && a.action==='修改商城排序' && Array.isArray(val)) {
      out[key]=val.filter(item=>item?.enabled && ['pinned','price','newest','brand','views'].includes(item.key))
        .map(item=>item.key+(['asc','desc'].includes(item.dir)?'_'+item.dir:''));
    } else if (key==='mime' && typeof val==='string' && /^(image|video)\/[a-z0-9.+-]{1,24}$/i.test(val)) out[key]=val;
    else if (key==='attributes' || key==='internalNoteAttributes') restricted=true;
    else if (!['id','unitId','batchId','lotId','shipmentId','noteId','saleOrderId','refundId','scanId','sessionId','target','templateId','modelId','deleted_at','revision'].includes(key)) restricted=true;
  }
  return { value:Object.keys(out).length ? out : null, restricted };
}
function base(a) {
  return {
    id:String(a.id),action:a.action,title:title(a.action),area:a.area,objectId:a.object_id,
    actorId:a.actor_id,actorName:a.actor_name || (a.actor_source==='system'?'系统':'未关联员工'),
    actorRole:a.actor_role ? ROLE_LABELS[a.actor_role] || null : null,actorSource:a.actor_source,
    requestId:a.request_id,createdAt:a.created_at,document:a.document || null,related:Number(a.related || 1)
  };
}
function detail(a,u) {
  const rights=grants(u,a);
  const before=snapshot(a.before_data,a,rights),after=snapshot(a.after_data,a,rights);
  const reason=a.reason && rights.notes ? text(a.reason,500) : '';
  return {
    ...base(a),before:before.value,after:after.value,reason,
    restricted:before.restricted || after.restricted || !!(a.reason && !reason),
    ip:a.ip && /^[a-f\d:.]{2,64}$/i.test(a.ip) ? a.ip : null
  };
}
function list(r,u,d) {
  return { list:r.rows.map(a=>detail(a,u)),total:Number(r.total),page:d.page,pageSize:d.pageSize };
}
function cards(r,d) {
  const rows=r.rows.map(base);
  return { list:rows,total:Number(r.total),page:d.page,pageSize:d.pageSize,anchor:r.anchor,
    next:r.more && rows.length ? rows[rows.length-1].id : '' };
}
module.exports={ list,detail,cards,titles };

const { fail, hash } = require('./shared/gateway');
const { text, integer, money, date } = require('./shared/stock-input');
const { isPhone, isImei } = require('./shared/validate');

const buckets = ['all','active','overdue','today','unassigned','mine','waiting','pending_confirm','pending_pickup','completed','cancelled'];
const operations = ['create','update','close','refund','cancel'];
const methods = ['微信','支付宝','现金','银行卡','其他'];
const common = ['view','requestKey'];
const change = [...common,'reason','version'];
const financial = {
  close: ['amount','cost','method','costMethod','warrantyDays','pickupName','note','proof','expenseProof','paymentProof'],
  refund: ['amount','method','proof','kind'], cancel: ['to']
};
const stable = v => Array.isArray(v) ? v.map(stable) :
  v && typeof v==='object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])) : v;

function allowed(d, keys) {
  if (!d || typeof d!=='object' || Array.isArray(d) || Object.keys(d).some(k=>!keys.includes(k)))
    fail(400,'维修参数无效，不能记录设备密码');
}
function uuid(v) {
  const id = text(v,'编号',36).toLowerCase();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) fail(400,'记录编号格式无效');
  return id;
}
function choice(v, values, name) {
  if (!values.includes(v)) fail(400,name+'无效');
  return v;
}
function revision(v) {
  if (typeof v!=='string'||!/^[0-9a-f]{32}$/.test(v)) fail(400,'请先核对本次维修资料');
  return v;
}
function photos(list = []) {
  if (!Array.isArray(list) || list.length>9) fail(400,'每组凭证最多 9 张');
  const ids = list.map(item=>{
    allowed(item,['fileId']);
    return uuid(item.fileId);
  });
  if (new Set(ids).size!==ids.length) fail(400,'照片重复');
  return ids.map(fileId=>({fileId}));
}
function phone(v) {
  const mobile=text(v,'联系电话',11);
  if (!isPhone(mobile)) fail(400,'请填写有效手机号码');
  return mobile;
}
function page(d) {
  return {page:integer(d.page??1,'页码',1,1000000),pageSize:integer(d.pageSize??20,'每页数量',1,60)};
}
function chosenDate(day) {
  if (day===''||day===undefined) return '';
  date(day);
  return day;
}
// 已知的凭据字段一律拒绝，也拦截在故障和说明中以标签明文填写的设备密码。
function noPassword(d) {
  const credential=/(?:密码|口令|解锁码|\b(?:pin(?:码)?|password|passcode|pwd)\b)\s*(?:为|是|[:：=])?\s*[a-z0-9@#_*!.-]{3,}/i;
  for (const [key,v] of Object.entries(d)) {
    if (/(?:password|passcode|unlockCode|screenLock|^pin$|密码|口令)/i.test(key) ||
        typeof v==='string' && credential.test(v.normalize('NFKC'))) fail(400,'请移除密码，需要解锁时请顾客当面操作');
  }
}
function code(v) {
  const s=text(v,'设备标识',80,true).toUpperCase();
  if (s && !/^[A-Z0-9-]{4,80}$/.test(s)) fail(400,'请核对完整 IMEI 或序列号');
  if (/^\d{15}$/.test(s) && !isImei(s)) fail(400,'IMEI 校验位无效');
  return s;
}
function intake(d, writing) {
  const kind=choice(d.kind,['inventory','external'],'送修来源');
  if (kind==='inventory') {
    if (d.unitId!==undefined && d.identifier!==undefined || d.phone!==undefined || d.customer!==undefined || d.model!==undefined)
      fail(400,'库存送修仅按库存设备登记');
    if (d.unitId!==undefined) return {kind,unitId:uuid(d.unitId)};
    if (writing || !d.identifier) fail(400,'请选择本店库存设备');
    return {kind,identifier:code(d.identifier)};
  }
  if (d.unitId!==undefined) fail(400,'客户设备不能占用本店库存');
  return {kind,identifier:code(d.identifier),model:text(d.model,'设备型号',120),phone:phone(d.phone)};
}
function review(op,d,user) {
  const version=integer(d.version,'版本',1,2147483647);
  if (op==='cancel') {
    if (d.to!==undefined && d.to!=='cancelled') fail(400,'操作与工单状态不符');
    return {version,to:'cancelled'};
  }
  const x={version,amount:money(d.amount),method:choice(d.method,methods,'收支方式'),proof:photos(d.proof)};
  if (op==='refund') {
    if (d.kind!==undefined && d.kind!=='refund') fail(400,'退款类型有误');
    return {...x,kind:'refund'};
  }
  if (d.cost!==undefined || d.costMethod!==undefined || d.expenseProof?.length) {
    if (!user.visibleFields.includes('cost')) fail(403,'无权登记费用');
    x.cost=money(d.cost??0);
    x.costMethod=choice(d.costMethod||d.method,methods,'费用支付方式');
  }
  if (d.warrantyDays!==undefined && d.warrantyDays!=='') x.warrantyDays=integer(d.warrantyDays,'质保天数',0,3650);
  x.pickupName=text(d.pickupName,'交接人',100,true);
  x.note=text(d.note,'维修结果',2000,true);
  x.paymentProof=photos(d.paymentProof);
  x.expenseProof=photos(d.expenseProof);
  return x;
}
function prepareWork(action,d,id,user) {
  if (id) uuid(id);
  const version = () => integer(d.version,'工单版本',1,2147483647);
  if (action==='board') {
    const x={...page(d),bucket:choice(d.bucket||'active',buckets,'维修状态'),
      sort:choice(d.sort||'priority',['priority','new','old'],'排序'),keyword:text(d.keyword,'搜索',100,true)};
    if (d.kind) x.kind=choice(d.kind,['inventory','external'],'来源');
    if (d.engineerId) x.engineerId=uuid(d.engineerId);
    return x;
  }
  if (action==='get') return {view:choice(d.view,['record','contact','identity'],'工单资料')};
  if (action==='evidence') {
    return {view:'evidence',version:version(),purpose:choice(d.purpose,['appearance','pickup','payment','expense'],'附件用途'),
      ...(d.eventId?{eventId:uuid(d.eventId)}:{})};
  }
  if (action==='journal') return {...page(d),version:version(),view:choice(d.view,['events','payments'],'工单记录')};
  if (action==='intake') {
    allowed(d,['kind','unitId','identifier','model','phone']);
    return intake(d,false);
  }
  if (action==='reconcile') {
    allowed(d,['operation','requestKey']);
    return {operation:choice(d.operation,operations,'原操作'),requestKey:text(d.requestKey,'核对编号',100)};
  }
  if (action==='preview') {
    const op=choice(d.operation,['close','refund','cancel'],'核对项目');
    allowed(d,['operation','version',...financial[op]]);
    return {operation:op,...review(op,d,user)};
  }
  let body;
  if (action==='create') {
    allowed(d,[...common,'kind','unitId','model','identifier','customer','phone','fault','engineerId','expectedAt','photos','intakeVersion']);
    body={...intake(d,true),fault:text(d.fault,'故障描述',2000),expectedAt:chosenDate(d.expectedAt),
      intakeVersion:revision(d.intakeVersion),photos:photos(d.photos)};
    if (body.kind==='external') body.customer=text(d.customer,'联系人',100);
    if (d.engineerId) body.engineerId=uuid(d.engineerId);
  } else if (action==='update') {
    allowed(d,[...change,'customer','phone','fault','engineerId','expectedAt','diagnosis','waitingParts','photos']);
    body={version:version(),photos:photos(d.photos)};
    if (d.customer!==undefined) body.customer=text(d.customer,'联系人',100);
    if (d.phone!==undefined) body.phone=phone(d.phone);
    if (d.fault!==undefined) body.fault=text(d.fault,'故障描述',2000);
    if (d.diagnosis!==undefined) body.diagnosis=text(d.diagnosis,'检修记录',2000);
    if (d.engineerId!==undefined) body.engineerId=d.engineerId===''?'':uuid(d.engineerId);
    if (d.expectedAt!==undefined) body.expectedAt=chosenDate(d.expectedAt);
    if (d.waitingParts!==undefined) body.waitingParts=choice(d.waitingParts,[true,false],'待配件状态');
  } else {
    const op=choice(({close:'close',payment:'refund',transition:'cancel'})[action],['close','refund','cancel'],'维修操作');
    allowed(d,[...change,'confirmed','reviewVersion',...financial[op]]);
    if (d.confirmed!==true) fail(400,'请先确认本次实际办理的操作');
    body={...review(op,d,user),confirmed:true,reviewVersion:revision(d.reviewVersion)};
  }
  if (action!=='create') body.reason=text(d.reason,'处理说明',500);
  body.requestKey=text(d.requestKey,'提交标识',100);
  body.signature=hash(JSON.stringify(stable({actor:user.id,id,action,body})));
  return body;
}

module.exports={ noPassword, prepareWork };

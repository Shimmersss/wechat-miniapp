const { PERM, ROLE_LABELS, PERM_GROUPS, FIELD_LABELS } = require('../../../constants/roles');
const { UNIT_STATUS, LOAN_TYPE, LOAN_STATUS, AGENT_STATUS, STOCKTAKE_RESOLUTION, CHANNEL } = require('../../../constants/status');
const { LABELS, KIND_LABELS } = require('../../../constants/customer-requests');
const { storeTime } = require('../../../utils/format');
const { ROUTES } = require('../../../utils/router');
const { can } = require('../../../utils/permission');

const groups = [
  ['', '全部','audit'], ['sales','销售','done'], ['stock','库存','inventory'], ['team','员工','staff'],
  ['supply','采购','purchase'], ['service','维修与借还','repair'], ['agent','代理','agentReview'],
  ['contact','客户与分享','consult'], ['export','导出','report'], ['settings','配置','template'], ['other','其他','more']
].map(([key,label,icon])=>({key,label,icon}));
const documents={
  staff:['员工档案',ROUTES.STAFF,PERM.STAFF_MANAGE],
  role:['岗位权限',ROUTES.STAFF_ROLES,PERM.STAFF_MANAGE],
  unit:['设备档案',ROUTES.INVENTORY_DETAIL,PERM.INVENTORY_VIEW],
  sale:['销售单',ROUTES.SALES_DETAIL,[PERM.SALES_CREATE,PERM.REFUND,PERM.STATS_VIEW]],
  loan:['借还单',ROUTES.LOAN_DETAIL,PERM.LOAN_MANAGE],
  repair:['维修单',ROUTES.REPAIR_DETAIL,[PERM.REPAIR_HANDLE,PERM.REPAIR_QUOTE,PERM.REPAIR_CASH]],
  purchase:['采购单',ROUTES.PURCHASE_DETAIL,[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE]],
  stocktake:['盘点报告',ROUTES.STOCKTAKE_RESULT,PERM.STOCKTAKE]
};
function destination(doc,user) {
  const info=doc && documents[doc.type];
  if (!Array.isArray(info) || !doc.id || !can(user,info[2])) return null;
  return { label:info[0],text:doc.label,route:info[1],query:doc.type==='role'?{role:doc.id}:{id:doc.id} };
}
const short=id=>ROLE_LABELS[id] || String(id || '').slice(-8).toUpperCase();
function card(row,user) {
  const group=groups.find(g=>g.key===row.area) || groups[0];
  const document=destination(row.document,user);
  const icon=row.action.includes('借还')?'loans':group.icon;
  return {
    ...row, document, icon,areaText:group.label,
    time:storeTime(row.createdAt,'HH:mm:ss'),day:storeTime(row.createdAt,'YYYY-MM-DD'),
    actor:[row.actorName,row.actorRole].filter(Boolean).join(' · '),
    subject:document?.text || (row.objectId?'对象 '+short(row.objectId):''),
    source:row.actorSource==='current'?'按当前员工资料显示':row.actorSource==='recorded'?'记录时的员工资料':''
  };
}
function cards(list,user,previous,today,yesterday) {
  let last=previous;
  return list.map(r=>{
    const row=card(r,user);
    row.start=row.day!==last;
    row.dayHeading=row.day===today?'今天':row.day===yesterday?'昨天':row.day;
    last=row.day;
    return row;
  });
}
const amounts = {
  retail:'零售价', wholesale:'同行批发价', agentBase:'代理底价',cost:'成本',profit:'毛利',markup:'代理加价',
  markupMax:'加价上限',defaultMarkupMax:'默认加价上限',sharePrice:'分享价',amount:'金额',net:'净额',debit:'冲回金额'
};
const fields={
  ...amounts, status:'状态', name:'名称',roleKey:'岗位', phoneTail:'手机尾号', wechatBound:'微信绑定',sessions:'有效员工会话',
  showInShop:'商城展示', sharePeer:'同行分享', shareAgent:'允许代理转发',customerDesc:'顾客描述',peerDesc:'同行描述',internalNote:'内部备注',
  channel:'渠道',kind:'业务类型',type:'类型',version:'版本',revision:'修订号',active:'启用',condition:'新旧',categoryLabel:'分类',
  modelName:'型号',minimum:'最低可售数',label:'名称',brand:'品牌',series:'系列',qty:'数量',quantity:'数量',count:'数量',accepted:'通过',rejected:'异常',
  expectedCount:'应盘',scannedCount:'已盘',extraCount:'盘盈',changedCount:'期间变动',missingCount:'缺失',warrantyDays:'店保天数',
  refundCount:'退款笔数',width:'纸宽（毫米）',position:'顺序',total:'合计数量',size:'文件大小',viewDays:'热度天数',
  inspectionConfirmed:'已确认检测',receipt:'附凭证',costAccess:'包含成本',profitAccess:'包含毛利',resolution:'处理结论',result:'结果',
  payMethod:'收款方式', scope:'用途',identifierMode:'串码方式',carrier:'承运方',action:'操作',target:'对象',statuses:'盘点范围',
  unitCount:'设备数',fileCount:'文件数',itemCount:'明细数',tacCount:'号段数量',blockCount:'首页海报数',brandCount:'品牌数量',
  rows:'导出行数',labelRows:'标签行数',pinCount:'置顶数量',from:'起始时间',to:'截止时间',expiresAt:'到期时间',
  expectedAt:'预计时间',rules:'启用顺序',mime:'文件格式',permissions:'操作权限',visibleFields:'敏感字段'
};
const labels = {
  active:'在职',disabled:'停用',pending:'待处理',approved:'已通过',cancelled:'已取消',signed:'已签收',completed:'已完成',
  rejected:'已拒绝',member:'员工',in_progress:'进行中',open:'进行中',closed:'已结束',voided:'已作废',skipped:'已跳过',
  pass:'通过',failed:'不通过',fail:'不通过',recheck:'待复检',handled:'已处理',new:'全新',used:'二手',
  adjustment:'差价退款',return:'退货退款',external:'顾客送修',internal:'库存维修',stock:'库存维修',
  public:'公开照片',internal_note:'内部备注',imei:'IMEI',serial:'序列号',serial_imei:'序列号与 IMEI',
  SF:'顺丰速运',JD:'京东物流',OTHER:'其他',unit:'设备',extra:'额外扫码',missing:'缺失',found:'已找到',
  pinned:'手动置顶',brand:'品牌',newest_desc:'新上架优先',newest_asc:'库龄长优先',
  price_asc:'低价优先',price_desc:'高价优先',views:'浏览热度',price:'价格',newest:'上架时间'
};
const permissionLabels=Object.fromEntries(PERM_GROUPS.flatMap(g=>g.items));
function describe(key,v,row) {
  if (v==null || v==='') return '未填写';
  if (typeof v==='boolean') {
    if (key==='wechatBound') return v?'已绑定':'未绑定';
    return v?'是':'否';
  }
  if (Array.isArray(v)) return v.map(x=>describe(key,x,row)).join('、') || '无';
  if (key==='permissions') return permissionLabels[v] || v;
  if (key==='visibleFields') return FIELD_LABELS[v] || v;
  if (key==='roleKey') return ROLE_LABELS[v] || v;
  if (key==='channel') return CHANNEL[v]?.label || v;
  if (key==='type') return LOAN_TYPE[v]?.label || labels[v] || v;
  if (key==='scope') return v==='internal'?'内部凭据':labels[v] || v;
  if (key==='kind') return KIND_LABELS[v] || labels[v] || v;
  if (key==='resolution') return STOCKTAKE_RESOLUTION[v]?.label || labels[v] || v;
  if (key==='statuses') return UNIT_STATUS[v]?.label || labels[v] || v;
  if (key==='status') {
    if (row.area==='contact') return LABELS[v] || labels[v] || v;
    if (row.area==='agent') return AGENT_STATUS[v]?.label || labels[v] || v;
    if (row.action.includes('借还')) return LOAN_STATUS[v]?.label || labels[v] || v;
    return UNIT_STATUS[v]?.label || labels[v] || v;
  }
  if (key==='size') return v>=1024*1024?(v/1024/1024).toFixed(2)+' MB':Math.ceil(v/1024)+' KB';
  if (['from','to','expiresAt','expectedAt'].includes(key)) return v.length===10?v:storeTime(v);
  if (['condition','result','identifierMode','carrier','target','action','rules'].includes(key)) return labels[v] || v;
  return String(v);
}
function difference(row) {
  const left=row.before || {}, right=row.after || {}, changes=[],facts=[],policy=[];
  for (const key of Object.keys(fields)) {
    const prev=left[key], next=right[key];
    if (prev===undefined && next===undefined) continue;
    if (['permissions','visibleFields'].includes(key) && Array.isArray(prev) && Array.isArray(next)) {
      const add=next.filter(x=>!prev.includes(x)), remove=prev.filter(x=>!next.includes(x));
      if (add.length) policy.push({ key:key+'-add',text:describe(key,add,row),label:'新增'+fields[key],added:true });
      if (remove.length) policy.push({ key:key+'-remove',text:describe(key,remove,row),label:'移除'+fields[key],added:false });
      if (add.length || remove.length) continue;
    }
    const cash=!!amounts[key], label=fields[key];
    const privateValue=['internalNote','customerDesc','peerDesc','phoneTail'].includes(key);
    if (prev!==undefined && next!==undefined && JSON.stringify(prev)!==JSON.stringify(next)) {
      changes.push({key,label,cash,privateValue,prev:cash?prev:describe(key,prev,row),next:cash?next:describe(key,next,row)});
    } else {
      const value=next??prev;
      facts.push({key,label:next===undefined?'原'+label:label,cash,privateValue,value:cash?value:describe(key,value,row)});
    }
  }
  return {changes,facts,policy};
}
module.exports={ groups,short,card,cards,difference };

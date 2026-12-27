const { fail } = require('./gateway');
const { validateFields, validateSpecs, normalizeSpecs } = require('./template');
const { isImei, normalizeSerial, serialError, noSerialReasonError } = require('./validate');
const { PERM } = require('./roles');
const { UNIT_STATUS, PURCHASE_STATUS, STOCKTAKE_SCOPE, STOCKTAKE_DEFAULT_SCOPE, CARRIERS } = require('./status');
function text(v, label, max=100, optional=false) {
  if (optional && (v === undefined || v === '')) return '';
  if (typeof v !== 'string' || !v.trim() || v.trim().length>max) fail(400, `${label}格式无效`);
  return v.trim();
}
function integer(v,label,min=1,max=1000) {
  if (!['number','string'].includes(typeof v) || !/^\d+$/.test(String(v).trim()) || !Number.isSafeInteger(Number(v)) || Number(v)<min || Number(v)>max) fail(400,`${label}需为 ${min}～${max} 的整数`);
  return Number(v);
}
function money(v) {
  if (!['number','string'].includes(typeof v) || !/^\d{1,12}(\.\d{1,2})?$/.test(String(v).trim()) || Number(v)>999999999999.99) fail(400,'金额需为非负金额，最多两位小数');
  return String(v).trim();
}
function object(v,label) { if (!v || typeof v!=='object' || Array.isArray(v)) fail(400,`${label}格式无效`); return v; }
function rows(v,label) { if (!Array.isArray(v) || !v.length || v.length>100) fail(400,`${label}需为1～100项`); v.forEach(x=>object(x,label)); }
function choice(v,allowed,label) { if (!allowed.includes(v)) fail(400,`${label}无效`); }
function date(v) { text(v,'日期',10); if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v) fail(400,'日期格式无效'); }
function saleId(id,label) {
  const value=text(id,label,36).toLowerCase();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) fail(400,label+'格式无效');
  return value;
}
function prepare(action, input, params, user) {
  const d={...object(input,'参数')}, p={...params};
  // 动态参数在函数层拦截无效 UUID；分类、模板、型号使用原来的字符串 ID。
  if (p.id && !/^(categories|models|templates)\./.test(action) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.id)) fail(400,'记录标识格式无效');
  if (/\.list$|\.versions$|\.ledger$|sessions\.units|records\.(items|history)/.test(action)) {
    p.page=integer(d.page||1,'页码',1,1000000); p.pageSize=integer(d.pageSize||20,'每页数量',1,1000); p.limit=p.pageSize; p.offset=(p.page-1)*p.pageSize;
  }
  if (action==='templates.publish') {
    const err=validateFields(d.fields); if(err) fail(400,err);
    integer(d.baseVersion,'模板版本',1,1000000);
    if (d.descriptionPresets!==undefined) {
      const v=d.descriptionPresets;
      if(!v||typeof v!=='object'||['peer','customer'].some(k=>!Array.isArray(v[k])||v[k].length>6||v[k].some(s=>typeof s!=='string'||!s.trim()||s.length>200))) fail(400,'每类快捷描述最多6句，每句1～200字');
      d.descriptionPresets=Object.fromEntries(['peer','customer'].map(k=>[k,v[k].map(s=>s.trim())]));
    }
  }
  if (/categories\.(create|update)/.test(action) && d.identifierMode!==undefined) choice(d.identifierMode,['imei','serial','serial_imei'],'串码方式');
  if (/models\.(create|update)/.test(action)) {
    ['name','brandLabel','series','category'].forEach(k=>text(d[k],k,k==='name'?100:k==='category'?60:50));
    if (d.brandId !== undefined) d.brandId = text(d.brandId, '品牌', 50);
    const err=validateSpecs(d.specs); if(err) fail(400,err);
    if (d.specs!==undefined) d.specs=normalizeSpecs(d.specs);
    const tacs=d.tacs||[];
    if(!Array.isArray(tacs)||tacs.length>100||tacs.some(t=>typeof t!=='string'||!/^\d{8}$/.test(t))||new Set(tacs).size!==tacs.length) fail(400,'TAC 必须为不重复的八位数字');
    d.tacs=tacs; if(tacs.length) text(d.tacSource,'TAC 核验来源',200);
  }
  if (action === 'models.library') {
    const { SHOP_BRANDS } = require('./shop-brands');
    const brands = SHOP_BRANDS.filter(item => item.type === 'brand');
    const output = {
      page: integer(d.page ?? 1, '页码', 1, 1000000), pageSize: integer(d.pageSize ?? 30, '每页数量', 1, 60),
      tokens: [], priority: brands.map(item => item.key),
      manage: (d.manage === true || d.manage === 'true') && user.permissions.includes(PERM.TEMPLATE_MANAGE)
    };
    for (const [field,label,limit] of [['category','分类',60],['brand','品牌',50],['series','系列',50]]) {
      if (d[field] !== undefined && d[field] !== '') output[field] = text(d[field],label,limit);
    }
    if (output.series && !output.brand) fail(400,'请先选择品牌');
    if (d.keyword !== undefined && d.keyword !== '') {
      const phrase = text(d.keyword,'搜索词',80).normalize('NFKC').toLowerCase();
      for (const token of phrase.split(/\s+/).filter(Boolean)) {
        // 支持“苹果15pro”“红米 K70”等常用写法。机型名中的 iPhone 仍精确按原文匹配。
        const match = brands.find(b => b.names.some(name => /^[\u4e00-\u9fff]+$/.test(name) && token.startsWith(name)));
        if (!match) output.tokens.push(token);
        else {
          const name = match.names.find(n => token.startsWith(n));
          output.tokens.push(match.key);
          if (token.length > name.length) output.tokens.push(token.slice(name.length));
        }
      }
      if (output.tokens.length > 12) fail(400, '搜索词过多，请缩短关键词');
    }
    return { d: output, p };
  }
  if (['models.update','models.profile','categories.update'].includes(action)) p.id=text(p.id,'资料标识',60);
  if (['models.update','models.delete','categories.update'].includes(action) && d.version !== undefined &&
      (typeof d.version !== 'string' || !/^[0-9a-f]{64}$/.test(d.version))) fail(400,'资料版本无效');
  if (action === 'models.series') {
    d.category = text(d.category, '分类', 60);
    d.brand = text(d.brand, '品牌', 50);
  }
  if (action === 'models.delete') p.id = text(p.id, '型号', 60);
  if (action === 'models.list' || action === 'models.brands') {
    if (d.category !== undefined) d.category = text(d.category, '分类', 60);
    if (d.brand !== undefined && d.brand !== '') d.brand = text(d.brand, '品牌', 50); else delete d.brand;
    if (d.keyword !== undefined && d.keyword !== '') d.keyword = text(d.keyword, '搜索内容', 50); else delete d.keyword;
  }
  if (action === 'models.identify') {
    d.imei = text(d.imei, 'IMEI', 15);
    if (!isImei(d.imei)) fail(400, 'IMEI 格式或校验位无效');
  }
  if (/^(suppliers|purchase|shipment|acceptance)\./.test(action)) {
    const uuid = (v,label) => {
      if (typeof v !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v)) fail(400,label + '标识无效');
    };
    const shipment = data => {
      object(data,'运单');
      choice(data.carrier,CARRIERS.map(c=>c.value),'承运商');
      const trackingNo = text(data.trackingNo,'运单号',40);
      if (!/^[A-Za-z0-9]{8,40}$/.test(trackingNo)) fail(400,'运单号需为 8～40 位字母或数字');
      return { carrier: data.carrier, trackingNo };
    };
    if (d.version !== undefined) d.version=integer(d.version,'记录版本',1,Number.MAX_SAFE_INTEGER);
    if (d.supplierVersion !== undefined) d.supplierVersion=integer(d.supplierVersion,'供应商版本',1,Number.MAX_SAFE_INTEGER);
    if (d.requestKey !== undefined || action==='purchase.reconcile' || action==='acceptance.submit') {
      d.requestKey=text(d.requestKey,'提交编号',80);
      if (action!=='acceptance.submit' && !/^[A-Za-z0-9_-]{10,80}$/.test(d.requestKey)) fail(400,'提交编号无效');
    }
    if (action==='purchase.reconcile') choice(d.kind,['create','update','accept','reinspect','bind','receive','void','return','dispute'],'核对类型');
    if (d.requestKey && (['purchase.shipment','shipment.receive','purchase.void'].includes(action) ||
        action==='acceptance.resolve' && d.action!=='reinspect')) {
      if (d.version === undefined) fail(400,'请先读取最新采购单');
      const fields = {
        'purchase.shipment':['carrier','trackingNo'],
        'shipment.receive':['reason','note','receiptFileId'],
        'purchase.void':['reason'],
        'acceptance.resolve':['action','reason']
      };
      if (Object.keys(d).some(k=>!['requestKey','version',...fields[action]].includes(k))) fail(400,'采购操作包含无关参数');
      if (action==='shipment.receive') d.note=text(d.note,'签收备注',500,true);
      if (action==='acceptance.resolve') d.reason=text(d.reason,'处理说明',500);
    }
    if (/\.list$/.test(action)) {
      d.keyword=String(d.keyword || '').normalize('NFKC').trim();
      if (d.keyword.length>80) fail(400,'关键词最多 80 字');
      d.tokens=d.keyword.toLowerCase().split(/\s+/).filter(Boolean);
      if (d.tokens.length>8) fail(400,'最多同时搜索 8 项');
      if (d.view==='cards' && p.pageSize>100) fail(400,'每页最多 100 条');
    }
    if (/suppliers\.(create|update)/.test(action) && d.active!==undefined && typeof d.active!=='boolean') fail(400,'供应商状态无效');
    if (action==='suppliers.list') {
      if (d.active!==undefined) choice(String(d.active),['true','false'],'供应商状态');
      if (d.view!==undefined) choice(d.view,['cards','options'],'供应商视图');
    }
    if (/purchase\.(create|update|preview)/.test(action)) {
      rows(d.lines,'采购明细'); date(d.expectedAt); uuid(d.supplierId,'供应商');
      d.lines=d.lines.map(x=>({
        modelId: text(x.modelId,'型号',60), quantity: integer(x.quantity,'采购数量',1,1000),
        unitCost: money(x.unitCost), attributes: x.attributes===undefined ? {} : object(x.attributes,'采购规格')
      }));
      if (d.freight!==undefined) d.freight=money(d.freight);
      if (d.shipment!==undefined) d.shipment=shipment(d.shipment);
    }
    if (action==='purchase.list') {
      if (d.status) choice(d.status,Object.keys(PURCHASE_STATUS).filter(s=>s!=='voided'),'采购状态');
      if (d.supplierId) uuid(d.supplierId,'供应商');
      if (d.bucket) choice(d.bucket,['open','late','due','inspection','transit'],'采购进度');
      if (d.sort) choice(d.sort,['new','expected','work'],'排序');
      if (d.view!==undefined) choice(d.view,['cards'],'采购视图');
      if (d.bucket && d.view!=='cards') fail(400,'该筛选仅适用于采购卡片');
    }
    if (action==='acceptance.verify') {
      rows(d.items,'验收设备');
      const items=d.items.map(x=>{
        uuid(x.lineId,'采购明细');
        const item={lineId:x.lineId};
        if (x.templateVersion!==undefined) item.templateVersion=integer(x.templateVersion,'模板版本',1,1000000);
        for (const code of ['imei1','imei2','serialNo','noSerialReason']) {
          if (x[code]!==undefined && x[code]!=='') item[code]=text(x[code],'设备标识',100);
        }
        return item;
      });
      return {d:{version:integer(d.version,'采购版本',1,Number.MAX_SAFE_INTEGER),items},p};
    }
    if (action==='acceptance.list') {
      if (d.kind!==undefined) choice(d.kind,['all','todo','pass','issues','returned'],'验收进度');
      if (p.pageSize>50) fail(400,'每页最多 50 条验收记录');
    }
    if (d.exceptionId!==undefined) uuid(d.exceptionId,'异常记录');
    if (action==='purchase.void') {
      if (Object.keys(d).some(k=>!['reason','version','requestKey'].includes(k))) fail(400,'删除参数无效');
      d.reason=text(d.reason,'删除原因',200);
    }
    if (action==='purchase.shipment') Object.assign(d,shipment(d));
    if (action==='shipment.receive') {
      d.reason=text(d.reason,'签收说明',500);
      if (d.receiptFileId!==undefined) uuid(d.receiptFileId,'签收凭证');
    }
    if (action==='acceptance.submit') {
      rows(d.items,'验收设备');
      if (integer(d.declaredCount,'本次实收数量',1,100)!==d.items.length) fail(400,'实收数量与逐台扫码数量不一致');
      d.items.forEach(x=>choice(x.result,['pass','fail'],'验收结论'));
    }
    if (action==='acceptance.resolve') choice(d.action,['return','dispute','reinspect'],'异常处理方式');
  }
  if (action === 'pricing.suggest') {
    d.cost = money(d.cost);
    const targets = ['retailProfit','wholesaleProfit','agentProfit','retailMargin','wholesaleMargin','agentMargin'];
    if (d.targetProfit !== undefined && targets.some(k => d[k] !== undefined)) fail(400, '请选择一种定价方式');
    for (const k of ['targetProfit', ...targets]) if (d[k] !== undefined) d[k] = money(d[k]);
  }
  if (action === 'inbound.verify') {
    d.modelId = text(d.modelId, '型号', 60);
    rows(d.units, '核验设备');
    if (d.quantity !== undefined) d.quantity = integer(d.quantity, '入库数量', 1, 100);
    if (d.templateVersion !== undefined) d.templateVersion = integer(d.templateVersion, '模板版本', 1, 1000000);
    for (const row of d.units) {
      if (Object.keys(row).some(k => !['imei1','imei2','serialNo','noSerialReason','cost'].includes(k))) fail(400,'核验参数无效');
      for (const [k,v] of Object.entries(row)) {
        if (k === 'cost') money(v);
        else if (typeof v !== 'string' || v.length > 150) fail(400, '串码或原因格式无效');
      }
    }
  }
  if (action === 'inbound.reconcile' || (['inbound.single','inbound.batch'].includes(action) && d.requestKey !== undefined)) {
    if (typeof d.requestKey !== 'string' || !/^[A-Za-z0-9_-]{10,80}$/.test(d.requestKey)) fail(400,'入库提交编号无效');
    if (action === 'inbound.reconcile') choice(d.kind,['single','batch'],'入库方式');
  }
  if(action==='inbound.batch') rows(d.units,'入库设备');
  if(action==='inbound.single' || action==='inbound.batch') {
    const common=action==='inbound.single'?d:object(d.common||{},'公共参数');
    const seen=new Set();
    for(const row of action==='inbound.single'?[d]:d.units) {
      const x={...common,...row};
      if ((x.supplierId || x.attributes?.supplier || common.attributes?.supplier) &&
          (!user?.permissions?.includes(PERM.SUPPLIER_VIEW) || !user?.visibleFields?.includes('supplier')))
        fail(403,'无权限关联供应商，请从采购单验收');
      if (action==='inbound.batch' && row.quantity!==undefined) fail(400,'批量入库不支持按数量入库');
      for(const v of [x.imei1,x.imei2].filter(Boolean)) {if(!isImei(v))fail(400,'IMEI 格式或校验位无效'); if(seen.has(v))fail(400,'本次提交存在重复串码');seen.add(v);}
      // 序列号与原因的最终校验在库内按分类串码方式完成；这里先拦格式和本批重复
      if(x.serialNo!==undefined&&x.serialNo!==''){if(typeof x.serialNo!=='string')fail(400,'序列号格式无效');const err=serialError(x.serialNo);if(err)fail(400,err);const sn='SN:'+normalizeSerial(x.serialNo);if(seen.has(sn))fail(400,'本次提交存在重复序列号');seen.add(sn);}
      if(x.noSerialReason!==undefined&&x.noSerialReason!==''){if(typeof x.noSerialReason!=='string')fail(400,'无序列号原因格式无效');const err=noSerialReasonError(x.noSerialReason);if(err)fail(400,err);}
    }
    if(action==='inbound.single'&&d.quantity!==undefined) d.quantity=integer(d.quantity,'入库数量',1,100);
    if(action==='inbound.batch'&&common.quantity!==undefined) fail(400,'批量入库不支持按数量入库');
  }
  if(action==='inbound.checkSerial') {
    d.modelId=text(d.modelId,'型号',60);d.serialNo=text(d.serialNo,'序列号',40);
    const err=serialError(d.serialNo);if(err)fail(400,err);
  }
  if(action==='units.list') {
    if (d.view !== undefined) {
      choice(d.view, ['cards'], '库存视图');
      p.view = d.view;
      delete d.view;
    }
    for (const [key, values, label] of [
      ['condition', ['used', 'new'], '新旧状态'],
      ['sharing', ['shop', 'peer', 'agent', 'agent_off', 'private'], '展示范围'],
      ['sort', ['oldest', 'low', 'high'], '库存排序']
    ]) {
      if (d[key] === undefined) continue;
      if (p.view !== 'cards') fail(400, '此筛选只适用于库存卡片');
      choice(d[key], values, label);
    }
    if(d.status)choice(d.status,[...Object.keys(UNIT_STATUS),'today_sold'],'库存状态');
    if(d.ageingOver!==undefined)d.ageingOver=integer(d.ageingOver,'库龄',0,36500);
    for(const k of ['minPrice','maxPrice']) if(d[k]!==undefined)d[k]=money(d[k]);
    if(d.minPrice!==undefined&&d.maxPrice!==undefined&&Number(d.minPrice)>Number(d.maxPrice))fail(400,'最低价不能高于最高价');
    if (d.keyword) d.keyword = text(d.keyword, '搜索内容', 100);
    if(d.lotId!==undefined&&(typeof d.lotId!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(d.lotId)))fail(400,'批次标识无效');
    if(d.noSerial!==undefined){if(!['true',true].includes(d.noSerial))fail(400,'筛选参数无效');d.noSerial=true;}
    if(d.category!==undefined)d.category=text(d.category,'分类',60);
  }
  if(action==='units.price') {
    const keys=['retail','wholesale','agentBase'].filter(k=>d[k]!==undefined);
    if(!keys.length||Object.keys(d).some(k=>!['retail','wholesale','agentBase','reason','priceVersion'].includes(k)))fail(400,'改价参数无效');
    keys.forEach(k=>d[k]=money(d[k])); text(d.reason,'改价原因',500);
  }
  if (action === 'units.saveAlbum') {
    if (Object.keys(d).some(k => !['version', 'reason', 'fileIds'].includes(k))
        || typeof d.version !== 'string' || !/^[a-f0-9]{64}$/.test(d.version)
        || !Array.isArray(d.fileIds) || d.fileIds.length > 9
        || d.fileIds.some(id => typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))
        || new Set(d.fileIds.map(id => id.toLowerCase())).size !== d.fileIds.length)
      fail(400, '请选择最多九个不同的实拍文件');
    d.reason = text(d.reason, '更新原因', 200);
  }
  if (action === 'units.edit') {
    const allowed = ['editVersion', 'reason', 'cost', 'condition', 'attributes', 'peerDesc', 'customerDesc', 'internalNote'];
    if (Object.keys(d).some(key => !allowed.includes(key)) || !/^[a-f0-9]{64}$/.test(d.editVersion || ''))
      fail(400, '设备编辑参数无效');
    d.reason = text(d.reason, '修改原因', 500);
    if (d.cost !== undefined) d.cost = money(d.cost);
    if (d.condition !== undefined) choice(d.condition, ['used', 'new'], '新旧状态');
    if (d.attributes !== undefined) object(d.attributes, '机况参数');
    for (const [key, label] of [['peerDesc', '同行描述'], ['customerDesc', '顾客描述'], ['internalNote', '内部备注']]) {
      if (d[key] !== undefined) d[key] = text(typeof d[key] === 'string' ? d[key].trim() : d[key], label, 4000, true);
    }
  }
  if(action==='units.void') {
    if(Object.keys(d).some(k=>k!=='reason'))fail(400,'删除参数无效');
    d.reason=text(d.reason,'删除原因',200);
  }
  if (action === 'units.labels.export') {
    if (Object.keys(d).some(key => !['unitIds', 'reason'].includes(key))
        || !Array.isArray(d.unitIds) || !d.unitIds.length || d.unitIds.length > 50
        || d.unitIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
        || new Set(d.unitIds.map(id => id.toLowerCase())).size !== d.unitIds.length)
      fail(400, '请选择 1 至 50 台不同的设备');
    d.reason = text(d.reason, '导出原因', 200);
  }
  if (['units.flags', 'units.flags.batch', 'units.flags.check'].includes(action)) {
    if (d.reason !== undefined || d.expected !== undefined) d.reason = text(d.reason, '调整原因', 200);
    if (action !== 'units.flags') {
      const check = action === 'units.flags.check';
      const keys = check ? ['unitIds'] : ['unitIds', 'shareAgent', 'expected', 'reason'];
      if (Object.keys(d).some(k => !keys.includes(k))
          || (!check && typeof d.shareAgent !== 'boolean') || !Array.isArray(d.unitIds) || !d.unitIds.length || d.unitIds.length > 100
          || d.unitIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
          || new Set(d.unitIds.map(id => id.toLowerCase())).size !== d.unitIds.length)
        fail(400, '请选择 1 至 100 台不同的设备并指定开关');
      if (d.expected !== undefined && (!Array.isArray(d.expected) || d.expected.length !== d.unitIds.length
          || d.expected.some(state => typeof state !== 'boolean'))) fail(400, '原开关状态与所选设备不对应');
    } else if (d.expected !== undefined) {
      object(d.expected, '原报价和展示范围');
      integer(d.expected.priceVersion, '价格版本', 0, Number.MAX_SAFE_INTEGER);
      object(d.expected.flags, '原展示范围');
    }
  }
  if(action==='units.recheck') {choice(d.result,['pass','fail'],'复检结论');integer(d.inspectionVersion,'复检版本',1,1000000);if(d.attributes!==undefined)object(d.attributes,'复检参数');}
  if(action==='units.restock') {
    d.reason=text(d.reason,'重新入库原因',500);
    if(typeof d.restockToken!=='string'||!/^\d{0,20}$/.test(d.restockToken)) fail(400,'设备流水标识无效');
  }
  if(action==='sessions.create'||action==='sessions.preview') {
    const statuses=d.statuses===undefined?STOCKTAKE_DEFAULT_SCOPE:d.statuses;
    if(!Array.isArray(statuses)||!statuses.length||statuses.some(s=>!STOCKTAKE_SCOPE.includes(s)))fail(400,'盘点范围只能选择在店内的库存状态');
    d.statuses=[...new Set(statuses)].sort(); d.modelId=d.modelId?text(d.modelId,'型号',60):null; d.category=d.category?text(d.category,'分类',60):null;
    if(d.modelId&&d.category)fail(400,'型号和分类只能选一种范围');d.note=text(d.note,'盘点说明',200,true);
  }
  if(action==='sessions.list'&&d.status)choice(d.status,['open','closed','cancelled'],'盘点单状态');
  if(action==='sessions.units'&&d.view!=='work'&&d.state)choice(d.state,['pending','scanned','extra'],'清单类型');
  if(action==='records.resolve') {choice(d.type,['unit','extra'],'差异类型');choice(d.resolution,d.type==='unit'?['pending','found','lost']:['pending','handled'],'处理结果');text(d.note,'处理说明',200);}
  if(action==='sales.quote'||action==='sales.create') {
    rows(d.items,'销售设备');const seen=new Set();
    d.items=d.items.map(x=>{const unitId=saleId(x.unitId,'设备编号');if(seen.has(unitId))fail(400,'销售设备重复');seen.add(unitId);const channel=x.channel||'retail';choice(channel,['retail','wholesale','agent'],'销售渠道');if(x.price!==undefined)money(x.price);return {unitId,channel,priceVersion:x.priceVersion,...(x.price!==undefined?{price:x.price}:{})};}).sort((a,b)=>a.unitId.localeCompare(b.unitId));
    if(action==='sales.create'){
      text(d.requestKey,'提交标识',80);
      choice(d.payMethod,['微信','支付宝','现金','银行卡','分期'],'付款方式');
      if(d.paymentConfirmed!==true)fail(400,'请确认实际收款并选择付款方式');
    }
  }
  if (action === 'sales.reconcile') {
    choice(d.kind, ['sale', 'refund'], '核对类型');
    d.requestKey = text(d.requestKey, '提交标识', 80);
    d.reason = text(d.reason, '核对原因', 100);
    if (d.kind === 'refund' && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(d.orderId || ''))
      fail(400, '销售单编号无效');
    if ((d.kind === 'sale' && d.orderId !== undefined) ||
      Object.keys(d).some(k => !['kind','requestKey','orderId','reason'].includes(k))) fail(400, '核对参数无效');
  }
  if (action === 'sales.ticket') {
    choice(d.width, [58, 80], '小票纸宽');
    d.refundCount = integer(d.refundCount, '退款笔数', 0, 1000000);
    d.reason = text(d.reason, '导出原因', 100);
    if (Object.keys(d).some(k => !['width','refundCount','reason'].includes(k))) fail(400, '小票参数无效');
  }
  if(action==='sales.list') {
    if(d.status)choice(d.status,['paid','partially_refunded','refunded'],'销售状态');
    for(const k of ['from','to'])if(d[k])date(d[k]);
    if (d.from && d.to && d.from > d.to) fail(400, '开始日期不能晚于结束日期');
    if(d.keyword)d.keyword=text(d.keyword,'搜索',100);
    if(d.sellerId)text(d.sellerId,'销售员',36);
  }
  if(action==='sales.refund') {
    text(d.reason,'退款原因',500);text(d.requestKey,'提交标识',80);
    choice(d.kind||'return',['return','adjustment'],'退款类型');rows(d.items,'退款项目');
    const seen=new Set();
    d.items=d.items.map(x=>{
      const itemId=saleId(x.itemId,'销售明细');
      if(seen.has(itemId))fail(400,'退款明细重复');
      seen.add(itemId);
      if(x.amount!==undefined)money(x.amount);
      else if(d.kind==='adjustment')fail(400,'差价退款需填写退款金额');
      return {...x,itemId};
    });
  }
  return {d,p};
}
module.exports={prepare,text,money,integer,date};

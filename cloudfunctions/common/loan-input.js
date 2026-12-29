/** 交接、归还与复检的输入契约。旧客户端继续使用同一摘要算法。 */
const { fail, hash } = require('./gateway');
const { text, integer, date } = require('./stock-input');
const { isPhone, isImei, serialError } = require('./validate');

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  return v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
}

function allowed(d, keys) {
  if (!d || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).some(k => !keys.includes(k)))
    fail(400, '借还参数无效');
}
function uuid(v) {
  const id = text(v, '记录标识', 36).toLowerCase();
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) fail(400, '记录标识无效');
  return id;
}
function rows(v) {
  if (!Array.isArray(v) || !v.length || v.length > 50) fail(400, '每次须选择 1 至 50 台设备');
  return v;
}
function unique(ids, message = '设备重复') {
  if (new Set(ids).size !== ids.length) fail(400, message);
  return ids;
}
function photos(v = [], required = false) {
  if (!Array.isArray(v) || v.length > 9 || (required && !v.length)) fail(400, '归还时每台须附 1 至 9 张内部凭证');
  return unique(v.map(f => uuid(f?.fileId)), '凭证重复').map(fileId => ({ fileId }));
}
function devices(input) {
  const seen = [];
  const normalized = rows(input).map(x => {
    allowed(x, ['modelId','imei1','imei2','serialNo','ram','grade','storage','color','condition','description']);
    const modelId = text(x.modelId, '型号', 60);
    const condition = x.condition ?? 'used';
    const serialNo = text(x.serialNo, '序列号', 40, true).toUpperCase();
    const imei1 = text(x.imei1, 'IMEI 1', 15, true);
    const imei2 = text(x.imei2, 'IMEI 2', 15, true);
    if (!['new','used'].includes(condition)) fail(400, '请选择全新或二手，成色请单独填写');
    if (!imei1 && !serialNo) fail(400, '借入设备须提供完整串码');
    if (imei2 && !imei1) fail(400, '请先填写主卡 IMEI');
    if (serialNo) {
      const err = serialError(serialNo);
      if (err) fail(400, err);
      seen.push('SN:' + modelId + ':' + serialNo);
    }
    for (const code of [imei1, imei2].filter(Boolean)) {
      if (!isImei(code)) fail(400, '借入 IMEI 无效');
      seen.push(code);
    }
    const device = { modelId, condition, description: text(x.description, '设备交接描述', 2000, true) };
    if (serialNo) device.serialNo = serialNo;
    if (imei1) device.imei1 = imei1;
    if (imei2) device.imei2 = imei2;
    for (const key of ['ram','grade','storage','color']) {
      if (x[key] !== undefined && x[key] !== '') device[key] = text(x[key], '设备规格', 100);
    }
    return device;
  });
  unique(seen, '借入串码重复');
  return normalized;
}
function verify(d) {
  if (d.type === 'borrow_in') {
    allowed(d, ['type','devices']);
    return { type: d.type, devices: devices(d.devices) };
  }
  if (d.type === 'loan_out' && d.unitIds !== undefined) {
    allowed(d, ['type','unitIds']);
    return { type: d.type, unitIds: unique(rows(d.unitIds).map(uuid)) };
  }
  if (!['loan_out','return'].includes(d.type)) fail(400, '核对方式无效');
  const back = d.type === 'return';
  allowed(d, back ? ['type','codes','id'] : ['type','codes']);
  const codes = rows(d.codes).map(raw => text(raw, '设备标签或完整串码', 40));
  return { type: d.type, codes, ...(back ? { id: uuid(d.id) } : {}) };
}
function paging(d, max) {
  return { page: integer(d.page ?? 1, '页码', 1, 1000000), pageSize: integer(d.pageSize ?? 20, '每页数量', 1, max) };
}
function prepare(action, input, id, user) {
  const d = { ...input };
  if (id) uuid(id);
  if (action === 'options') return {};
  if (action === 'get') {
    if (d.view && !['record','contact'].includes(d.view)) fail(400, '详情类型无效');
    return d.view ? { view: d.view } : {};
  }
  if (action === 'candidates') {
    allowed(input, ['unitIds']);
    return { unitIds: unique(rows(d.unitIds).map(uuid)) };
  }
  if (action === 'evidence') {
    return { view: 'evidence', ...paging(d, 20), eventId: uuid(d.eventId), ...(d.unitId ? { unitId: uuid(d.unitId) } : {}) };
  }
  if (action === 'verify') return verify(d);
  if (action === 'reconcile') {
    allowed(input, ['operation','requestKey']);
    if (!['create','return','recheck','void'].includes(d.operation)) fail(400, '核对操作无效');
    return { operation: d.operation, requestKey: text(d.requestKey, '核对编号', 100) };
  }
  if (action === 'list') {
    const board = d.view === 'board';
    if (d.view && !board) fail(400, '列表类型无效');
    const { page, pageSize } = paging(d, board ? 60 : 1000);
    if (d.type && !['loan_out','borrow_in'].includes(d.type)) fail(400, '借还类型无效');
    if (d.status && !['active','overdue','returned_recheck','closed',...(board ? ['today','all'] : [])].includes(d.status))
      fail(400, '借还状态无效');
    if (d.dueAt) date(d.dueAt);
    return { page, pageSize, offset: (page - 1) * pageSize, type: d.type || '', status: d.status || '',
      keyword: text(d.keyword, '搜索', 100, true), ...(board ? { view: 'board' } : {}), ...(d.dueAt ? { dueAt: d.dueAt } : {}) };
  }
  if (d.view !== undefined && d.view !== 'work') fail(400, '提交类型无效');
  if (action === 'void' && !d.view) {
    allowed(input, ['reason']);
    return { reason: text(d.reason, '删除原因', 200) };
  }
  const work = ['view','requestKey','reason'];
  const financial = ['deposit','overdueFee','compensation'];
  allowed(input, action === 'create'
    ? [...work,'type','unitIds','devices','counterparty','phone','dueAt','remark','photos','handoverVersion',...financial]
    : [...work,'version',...(action === 'void' ? [] : [action === 'return' ? 'items' : 'unitIds'])]);
  for (const key of financial) {
    if (d[key] != null && !['', 0, '0', '0.00'].includes(d[key])) fail(400, '借还不收押金、逾期费和损坏赔偿');
  }
  d.signature = hash(JSON.stringify(canonical(action === 'create'
    ? { actor: user.id, ...input } : { action, actor: user.id, ...input })));
  d.requestKey = text(d.requestKey, '提交标识', 100);
  d.reason = text(d.reason, '处理说明', action === 'void' ? 200 : 500);
  if (action === 'create') {
    d.counterparty = text(d.counterparty, '对方', 120);
    d.phone = text(d.phone, '联系电话', 30);
    d.remark = text(d.remark, '备注', 2000, true);
    date(d.dueAt);
    if (!['loan_out','borrow_in'].includes(d.type) || !isPhone(d.phone)) fail(400, '请核对借还类型和 11 位联系电话');
    if (d.type === 'loan_out' ? d.devices !== undefined : d.unitIds !== undefined) fail(400, '请按借还类型填写设备');
    if ((d.view === 'work' || d.handoverVersion !== undefined) &&
        (typeof d.handoverVersion !== 'string' || !/^[0-9a-f]{32}$/.test(d.handoverVersion))) fail(400, '请先核对本批设备');
    d.photos = photos(d.photos);
    if (d.type === 'loan_out') d.unitIds = unique(rows(d.unitIds).map(uuid));
    else d.devices = devices(d.devices);
  } else {
    d.version = integer(d.version, '版本', 1, 2147483647);
    if (action === 'return') {
      d.items = rows(d.items).map(x => {
        allowed(x, ['unitId','condition','damage','photos']);
        return { unitId: uuid(x.unitId), condition: text(x.condition, '归还外观和功能结论', 2000),
          damage: text(x.damage, '损坏描述', 2000, true), photos: photos(x.photos, true) };
      });
      unique(d.items.map(x => x.unitId));
    } else if (action === 'recheck') d.unitIds = unique(rows(d.unitIds).map(uuid));
  }
  return d;
}
module.exports = { prepare };

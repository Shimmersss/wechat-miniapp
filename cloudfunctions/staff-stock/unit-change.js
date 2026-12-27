const { fail, rpc } = require('./shared/gateway');
const { text } = require('./input');
const { canSee } = require('./view');

const operations = ['price','edit','saveAlbum','recheck','restock','withdrawal','soldArchive','void','flags','flags.batch'];
const actions = new Set(operations.map(key => 'units.' + key));

function unpack(action, input) {
  if (action === 'units.reconcile') {
    if (!operations.includes(input.operation) || Object.keys(input).some(k => !['operation','requestKey'].includes(k)))
      fail(400, '核对库存操作时只需操作类型和原编号');
    return { key: requestKey(input), payload: { operation: input.operation } };
  }
  if (!actions.has(action) || (input.requestKey === undefined && input.view === undefined)) return { payload: input };
  if (input.view !== 'work') fail(400, '库存提交方式无效');
  const { view, requestKey: key, ...payload } = input;
  if (['units.flags', 'units.flags.batch'].includes(action) && payload.expected === undefined)
    fail(400, '请核对当前展示范围');
  if (action === 'units.recheck' && Object.keys(payload).some(k => !['attributes','inspectionVersion','result','reason'].includes(k)))
    fail(400, '复检参数无效');
  payload.reason = text(payload.reason, '操作原因', 500);
  return { key: requestKey(input), payload };
}

function requestKey(input) {
  if (typeof input.requestKey !== 'string' || !/^[A-Za-z0-9_-]{10,80}$/.test(input.requestKey))
    fail(400, '库存提交编号无效');
  return input.requestKey;
}

// 两种提交入口共用字段和权限检查，回执只返回操作类型、设备编号或批量结果。
function validate(action, d, user) {
  if (action === 'units.price' && (
    (d.wholesale !== undefined && !canSee(user, 'wholesalePrice')) ||
    (d.agentBase !== undefined && !canSee(user, 'agentBase'))
  )) fail(403, '不能修改无权查看的价格');
  if (action === 'units.soldArchive' || action === 'units.withdrawal') {
    const archived = action === 'units.soldArchive';
    if (user.role !== 'boss') fail(403, archived ? '仅老板账号可以归档或恢复已售设备' : '仅老板账号可以移出或恢复可售库存');
    const key = archived ? 'archived' : 'withdrawn';
    if (typeof d[key] !== 'boolean' || typeof d.cycle !== 'string' || !/^\d{0,20}$/.test(d.cycle)
        || Object.keys(d).some(k => ![key,'reason','cycle'].includes(k))) fail(400, archived ? '归档参数无效' : '库存操作参数无效');
    d.reason = text(d.reason, '操作原因', 200);
  }
}

function submit(action, key, d, p, user, requestId) {
  return rpc('api_unit_submission', {
    p_action: action, p_params: p, p_data: d, p_key: key, p_user: user, p_request_id: requestId
  });
}

module.exports = { unpack, validate, submit };

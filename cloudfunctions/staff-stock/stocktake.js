const { fail, rpc } = require('./shared/gateway');
const { text, integer } = require('./input');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const operations = ['sessions.create', 'sessions.scan', 'sessions.undo', 'sessions.cancel', 'sessions.close', 'records.resolve'];
const routes = ['records.extra', 'sessions.extra', 'sessions.preview', 'sessions.review', 'sessions.check', 'sessions.undo', 'records.items', 'records.history'];
const variants = ['records.list', 'sessions.units', ...operations];

function handles(action, data) {
  if (data.view === 'stamp' && ['sessions.get', 'records.get'].includes(action)) return true;
  return routes.includes(action) || (data.view === 'work' && variants.includes(action));
}

function oneOf(value, choices, label) {
  if (!choices.includes(value)) fail(400, label + '无效');
  return value;
}

function entry(data) {
  const type = oneOf(data.type, ['unit', 'extra'], '差异类型');
  const target = text(data.target, '差异项', 80);
  if (!(type === 'unit' ? uuid : /^(0|[1-9]\d{0,7})$/).test(target)) fail(400, '差异项编号无效');
  return { type, target };
}

function parameters(action, d) {
  const requestKey = text(d.requestKey, '核对编号', 80);
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(requestKey)) fail(400, '核对编号格式无效');
  if (action === 'sessions.check') return { requestKey, operation: oneOf(d.operation, operations, '盘点操作') };
  if (action === 'sessions.create') {
    if (!/^[a-f0-9]{32}$/.test(d.scopeVersion)) fail(400, '请先预览当前盘点范围');
    const { statuses, category, modelId, note, scopeVersion } = d;
    return { requestKey, statuses, category, modelId, note, scopeVersion };
  }
  if (action === 'sessions.scan') {
    if (!Array.isArray(d.codes) || d.codes.length < 1 || d.codes.length > 100) fail(400, '每次可核对 1～100 个编号');
    const codes = d.codes.map((raw, index) => {
      const label = '第 ' + (index + 1) + ' 行';
      const code = text(raw, label, 80);
      if (!/^[A-Za-z0-9-]{1,80}$/.test(code)) fail(400, label + '请填写单个设备编号、序列号或 IMEI');
      return code;
    });
    return { requestKey, codes };
  }
  if (action === 'sessions.undo') {
    if (!uuid.test(d.scanId)) fail(400, '扫码记录编号无效');
    return { requestKey, scanId: d.scanId, reason: text(d.reason, '撤销原因', 200) };
  }
  if (action === 'sessions.close') {
    if (!/^[a-f0-9]{32}$/.test(d.version)) fail(400, '请先核对结盘清单');
    return { requestKey, version: d.version };
  }
  if (action === 'sessions.cancel') {
    return { requestKey, revision: integer(d.revision, '盘点版本', 1, Number.MAX_SAFE_INTEGER), reason: text(d.reason, '作废原因', 200) };
  }
  if (action === 'records.resolve') {
    if (d.previous !== 'new' && !uuid.test(d.previous)) fail(400, '请先核对最新处理意见');
    return { requestKey, ...entry(d), previous: d.previous, resolution: d.resolution, note: text(d.note, '处理说明', 200) };
  }
  fail(400, '无效的盘点操作');
}

function run(action, p, d, user, requestId) {
  if (p.pageSize > 100) fail(400, '盘点每页最多 100 项');
  const args = { p_params: p, p_user: user };
  if (action === 'sessions.extra' || action === 'records.extra') {
    const report = action === 'records.extra';
    const target = entry({ type: report ? 'extra' : 'unit', target: d.target }).target;
    return rpc('api_stocktake_extra', { p_id: p.id, p_target: target, p_report: report, p_user: user });
  }
  if (action === 'sessions.get' || action === 'records.get')
    return rpc('api_stocktake_stamp', { p_id: p.id, p_report: action === 'records.get', p_user: user });
  if (action === 'sessions.preview') {
    const { statuses, modelId, category } = d;
    return rpc('api_stocktake_preview', { p_data: { statuses, modelId, category }, p_user: user });
  }
  if (action === 'sessions.review') return rpc('api_stocktake_review', { p_id: p.id, p_user: user });
  if (action === 'records.history') return rpc('api_stocktake_history', { ...args, p_data: entry(d) });
  if (action === 'records.list') {
    const keyword = text(d.keyword, '关键词', 80, true);
    const bucket = oneOf(d.bucket || 'open', ['open', 'todo', 'closed', 'cancelled'], '盘点进度');
    if (d.mine !== undefined) oneOf(d.mine, [true, false, 'true', 'false', '1', '0'], '发起人');
    return rpc('api_stocktake_board', { ...args, p_data: { keyword, bucket, mine: ['1', 'true', true].includes(d.mine) } });
  }
  if (action === 'sessions.units' || action === 'records.items') {
    const report = action === 'records.items';
    const states = report ? ['todo', 'done', 'missing', 'extra', 'changed', 'scanned'] : ['pending', 'scanned', 'extra', 'changed', 'undone'];
    const state = oneOf(d.state || states[0], states, '清单类型');
    const query = { state, keyword: text(d.keyword, '关键词', 80, true) };
    if (d.version !== undefined) query.version = text(d.version, '清单版本', 80);
    return rpc('api_stocktake_items', { ...args, p_report: report, p_data: query });
  }
  return rpc('api_stocktake_operation', { ...args, p_action: action, p_data: parameters(action, d), p_request_id: requestId });
}

module.exports = { handles, run };

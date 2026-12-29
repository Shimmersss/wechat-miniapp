const moduleStarted = process.hrtime.bigint();
const { createHandler, rpc, fail } = require('./shared/gateway');
const { requireUser } = require('./shared/identity');
const { PERM } = require('./shared/roles');
const { prepare } = require('./shared/loan-input');
const { view } = require('./shared/loan-view');
const { resolveFiles } = require('./shared/stock-files');

const routes = [
  ['GET', '/loans/options', 'options'],
  ['POST', '/loans/candidates', 'candidates'],
  ['POST', '/loans/verify', 'verify'],
  ['POST', '/loans/reconcile', 'reconcile'],
  ['GET', '/loans', 'list'],
  ['POST', '/loans', 'create'],
  ['GET', '/loans/:id/evidence', 'evidence'],
  ['GET', '/loans/:id', 'get'],
  ['DELETE', '/loans/:id', 'void'],
  ['POST', '/loans/:id/return', 'return'],
  ['POST', '/loans/:id/recheck', 'recheck']
];

async function handle(action, ctx) {
  const user = await requireUser(ctx);
  if (!user.staffNo || !user.permissions.includes(PERM.LOAN_MANAGE)) fail(403, '仅有借还权限的员工可管理借还');
  if (action === 'void' && user.role !== 'boss') fail(403, '仅老板账号可以删除借还记录');
  const id = ctx.params.id || null;
  const d = prepare(action, ctx.data, id, user);
  if (action === 'candidates') {
    if (!user.permissions.includes(PERM.INVENTORY_VIEW)) fail(403, '无权限查看库存');
    return rpc('api_loan_candidates', { p_ids: d.unitIds, p_user: user });
  }
  const args = { p_data: d, p_user: user };
  if (action === 'verify') return rpc('api_loan_preflight', args);
  if (action === 'list' && d.view === 'board') return rpc('api_loan_agenda', args);
  if (action === 'evidence' || (action === 'get' && d.view)) {
    const record = await rpc('api_loan_record', { p_id: id, ...args });
    if (action !== 'evidence') return record;
    await resolveFiles(record, user);
    const { attached, expected, page, pageSize, total } = record;
    if (attached.length !== expected || attached.some(f => !f.resolved_url)) fail(403, '交接凭证不可用，请刷新后重试');
    return { page, pageSize, total, list: attached.map(f => ({ fileId: f.id, mime: f.mime, url: f.resolved_url })) };
  }
  const operation = ['create','return','recheck','reconcile'].includes(action) || action === 'void' && d.view;
  const result = await rpc(operation ? 'api_loan_operation' : 'api_loans',
    { p_action: action, p_id: id, ...args, p_request_id: ctx.requestId });
  if (d.view === 'work' || action === 'reconcile') return result;
  await resolveFiles(result, user);
  return view(action, result, user, d);
}

const handlers = routes.map(([method, path, action]) => [method, path, ctx => handle(action, ctx)]);
exports.main = require('./shared/startup-timing')(createHandler(handlers), moduleStarted);

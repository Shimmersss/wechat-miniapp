const moduleStarted = process.hrtime.bigint();
const { createHandler, rpc, fail } = require('./shared/gateway');
const { requireUser } = require('./shared/identity');
const { prepare } = require('./shared/repair-input');
const { view } = require('./shared/repair-view');
const { resolveFiles } = require('./shared/stock-files');
const { prepareWork, noPassword } = require('./work');

const routes = [
  ['GET','/repair-orders/options','options'], ['GET','/repair-orders/board','board'],
  ['GET','/repair-orders/stats','stats'], ['GET','/repair-orders','list'],
  ['POST','/repair-orders/intake','intake'], ['POST','/repair-orders/reconcile','reconcile'],
  ['POST','/repair-orders','create'], ['GET','/repair-orders/:id','get'],
  ['GET','/repair-orders/:id/evidence','evidence'], ['GET','/repair-orders/:id/journal','journal'],
  ['POST','/repair-orders/:id/preview','preview'], ['PUT','/repair-orders/:id','update'],
  ...['quote','confirm','payment','transition','close'].map(k=>['POST','/repair-orders/:id/'+k,k]),
  ['POST','/repair-orders/:id/parts/issue','issue'], ['POST','/repair-orders/:id/parts/return','return_parts'],
  ['GET','/repair-parts','parts.list'], ['POST','/repair-parts','parts.create'],
  ['POST','/repair-parts/:id/receive','parts.receive'], ['GET','/repair-parts/:id/ledger','parts.ledger']
];

async function handle(action, ctx) {
  const user = await requireUser(ctx);
  const id = ctx.params.id || null;
  const data = ctx.data;
  const policy = process.env.REPAIR_INTERNAL_COST_POLICY || 'capitalize';
  if (!['options','stats','list','get','board','journal','evidence'].includes(action)) noPassword(data);
  const work = ['intake','preview','journal','evidence','reconcile'].includes(action) ||
    action === 'get' && data.view || data.view === 'work';
  const input = work ? prepareWork(action,data,id,user) : prepare(action,data,id,user);
  const args = { p_user:user,p_data:input };
  if (work && action === 'board') return rpc('api_repair_agenda',args);
  if (action === 'intake') return rpc('api_repair_intake',args);
  const params = { ...args,p_id:id,p_policy:policy };
  if (action === 'preview') return rpc('api_repair_preview',params);
  if (work && ['get','journal','evidence'].includes(action)) {
    const record = await rpc('api_repair_record',params);
    if (action !== 'evidence') return record;
    await resolveFiles(record,user);
    if (record.attached.length !== record.expected || record.attached.some(f => !f.resolved_url))
      fail(403,'无权读取部分维修附件，请刷新后核对');
    return { list:record.attached.map(f=>({fileId:f.id,url:f.resolved_url})),total:record.expected,page:1,pageSize:9 };
  }
  const call = { ...params,p_action:action,p_request_id:ctx.requestId };
  if (work) return rpc('api_repair_operation',call);
  const result = await rpc('api_repairs',call);
  await resolveFiles(result,user);
  return view(action,result,user,input);
}
const handlers = routes.map(([method,path,action])=>[method,path,ctx=>handle(action,ctx)]);
exports.main = require('./shared/startup-timing')(createHandler(handlers),moduleStarted);

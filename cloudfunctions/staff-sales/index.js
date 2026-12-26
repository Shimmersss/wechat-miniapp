// 首个调用标记与模块加载时间用于区分真实新实例/热调用；不返回身份、请求头或环境配置。
const moduleStarted = process.hrtime.bigint();
const { createHandler, rpc, fail } = require('./shared/gateway');
const { requireUser } = require('./shared/identity');
const { PERM } = require('./shared/roles');
const { prepare, date, integer, text } = require('./shared/stock-input');
const { view } = require('./shared/stock-view');
const { resolveFiles } = require('./shared/stock-files');
const read = [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW];

async function listUnits(ctx) {
  const user = await requireUser(ctx);
  if (!user.staffNo || !read.some(perm => user.permissions.includes(perm))) fail(403, '无权限查看设备成交明细');
  const { mode = 'day', day } = ctx.data;
  if (!['day', 'sold', 'archived'].includes(mode)) fail(400, '明细类型无效');
  if (mode === 'day') date(day);
  else if (!user.permissions.includes(PERM.INVENTORY_VIEW)) fail(403, '无权限查看已售设备');
  const page = integer(ctx.data.page ?? 1, '页码', 1, 1000000);
  const pageSize = integer(ctx.data.pageSize ?? 20, '每页数量', 1, 100);
  const filters = {};
  for (const key of ['from', 'to']) {
    if (ctx.data[key]) {
      date(ctx.data[key]);
      filters[key] = ctx.data[key];
    }
  }
  if (filters.from && filters.to && filters.from > filters.to) fail(400, '开始日期不能晚于结束日期');
  if (ctx.data.keyword) filters.keyword = text(ctx.data.keyword, '搜索内容', 100);
  const result = await rpc('api_filtered_sales_units', {
    p_filters: filters,
    p_mode: mode, p_day: mode === 'day' ? day : null, p_limit: pageSize,
    p_offset: (page - 1) * pageSize, p_user: user
  });
  return { list: result.rows, total: Number(result.total), page, pageSize, summary: result.summary };
}
const definitions = [
  ['GET', '/sales/lookup', 'sales.lookup', [PERM.SALES_CREATE]],
  ['POST', '/sales/quote', 'sales.quote', [PERM.SALES_CREATE]],
  ['POST', '/sales-orders', 'sales.create', [PERM.SALES_CREATE]],
  ['GET', '/sales-orders', 'sales.list', read],
  ['GET', '/sales-orders/sellers', 'sales.sellers', read],
  ['GET', '/sales-orders/:id', 'sales.get', read],
  ['POST', '/sales-orders/:id/refund', 'sales.refund', [PERM.REFUND]],
  ['POST', '/sales-orders/:id/receipts', 'sales.receipts', [PERM.SALES_CREATE, PERM.REFUND]],
];
const handler = createHandler([['GET', '/sales/units', listUnits], ...definitions.map(([method,path,action,permissions]) => [method,path,async ctx => {
  const user = await requireUser(ctx);
  if (!user.staffNo || !permissions.some(p => user.permissions.includes(p))) fail(403, '无权限执行该操作');
  const {d,p} = prepare(action, ctx.data, ctx.params, user);
  const result = action === 'sales.receipts'
    ? await rpc('api_sales_receipts', {p_id:p.id,p_data:d,p_user:user,p_request_id:ctx.requestId})
    : await rpc('api_sales', {p_action:action,p_params:p,p_data:d,p_user:user,p_request_id:ctx.requestId});
  await resolveFiles(result,user);
  return view(action,result,p,user);
}])]);
exports.main = require('./shared/startup-timing')(handler, moduleStarted);

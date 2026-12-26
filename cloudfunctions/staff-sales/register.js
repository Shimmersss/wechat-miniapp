const { rpc, fail } = require('./shared/gateway');
const { date, integer, text } = require('./shared/stock-input');
const { PERM } = require('./shared/roles');

const STATUS = {
  orders: ['paid', 'partially_refunded', 'refunded'],
  events: ['collect', 'adjustment', 'return']
};
const METHODS = ['微信', '支付宝', '现金', '银行卡', '分期'];
const KEY_SET = new Set(['mode', 'keyword', 'from', 'to', 'method', 'receipt', 'sellerId', 'status', 'page', 'pageSize']);

async function register(data, user) {
  const { mode } = data;
  if (Object.keys(data).some(key => !KEY_SET.has(key)) ||
      !['orders', 'events', 'sold', 'archived', 'day'].includes(mode)) fail(400, '销售查询参数无效');
  if (['sold', 'archived'].includes(mode) && !user.permissions.includes(PERM.INVENTORY_VIEW)) fail(403, '无权限查看已售设备');
  const page = integer(data.page ?? 1, '页码', 1, 1000000);
  const pageSize = integer(data.pageSize ?? 20, '每页数量', 1, 100);
  const p = { mode, limit: pageSize, offset: (page - 1) * pageSize };
  for (const key of ['from', 'to']) if (data[key] !== undefined) {
    date(data[key]);
    if (data[key].startsWith('0000')) fail(400, '日期无效');
    p[key] = data[key];
  }
  if (p.from && p.to && p.from > p.to) fail(400, '开始日期不能晚于结束日期');
  if (mode === 'day' && (!p.from || p.to !== p.from)) fail(400, '请指定单个成交日');
  if (data.sellerId !== undefined) {
    if (typeof data.sellerId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(data.sellerId))
      fail(400, '销售员编号无效');
    p.sellerId = data.sellerId;
  }
  if (data.keyword !== undefined) p.keyword = text(data.keyword, '搜索内容', 100);
  if (data.method !== undefined) {
    if (!METHODS.includes(data.method)) fail(400, '原单收款方式无效');
    p.method = data.method;
  }
  if (data.status !== undefined) {
    if (!STATUS[mode]?.includes(data.status)) fail(400, '销售或退款状态无效');
    p.status = data.status;
  }
  if (data.receipt !== undefined) {
    if (!STATUS[mode] || !['has', 'missing'].includes(data.receipt)) fail(400, '收款凭证筛选无效');
    p.receipt = data.receipt;
  }
  const result = await rpc(STATUS[mode] ? 'api_sales_register' : 'api_sold_cards', { p, p_user: user });
  return { list: result.rows, page, pageSize, total: Number(result.total), summary: result.summary, counts: result.counts };
}
module.exports = { register };

/**
 * 代理端（框架文档 七、十三.1/.7）：加价归代理、固定金额上限、按单记账线下转账，只做一级邀请。
 * 代理只拿到分享价、自己的加价与上限；代理底价、成本不返回。
 */
const { http } = require('../../utils/request');

module.exports = {
  /** 申请成为代理 { name, phone, region, inviteCode?, agreed:true } → 本人代理资料；员工账号不能申请 */
  apply: (data) => http.post('/agent/applications', data, { loading: true, requireSession: true }),
  /** → { status: none|pending|active|rejected|disabled, name, phone, region, markupMax?, inviteCode?, inviterName?, reviewRemark? } */
  me: () => http.get('/agent/me', undefined, { requireSession: true, showError: false }),
  /** → { todayVisitors, todayViews, todayShares, lockedOrders, soldOrders, pendingAmount, settledAmount, markupMax } */
  overview: () => http.get('/agent/overview'),
  /** { keyword?, filter?, unitId?, page, pageSize } → 仅本代理可转发库存分页，blocked 为需调整的数量 */
  units: params => http.get('/agent/units', params, { showError: false }),
  /** { markup } → 服务端试算的分享价、上限、是否高于零售及用于提交核对的 revision，不写入 */
  quote: (unitId, data) => http.post(`/agent/units/${unitId}/quote`, data, { showError: false }),
  /** { markup } → 核对服务端报价版本和确认原因后返回保存结果 */
  setMarkup: (unitId, data, revision, reason) => http.put(`/agent/units/${unitId}/markup`, data, {
    header: { 'If-Match': '"' + revision + '"', 'X-Action-Reason': encodeURIComponent(reason) }, showError: false
  }),
  /** 代理链接下的订单 { status?, orderId?, page, pageSize } → 分页、各状态数量、服务器时间；顾客姓名电话已脱敏 */
  orders: (params) => http.get('/agent/orders', params, { showError: false }),
  /** 收益记录 { status?, orderId?, page, pageSize } → 分页和各状态数量，未指定订单时含账户汇总，冲回为负 */
  commissions: (params) => http.get('/agent/commissions', params, { showError: false }),
  /** 邀请码与直属代理（首期一级） → { inviteCode, members:[{ name, status, appliedAt }] } */
  invite: () => http.get('/agent/invite')
};

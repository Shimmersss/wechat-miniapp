/** 代理审核、代理订单与收益转账（员工端，授权角色）；服务端逐接口校验 agent:review / agent:settle */
const { http } = require('../../utils/request');

module.exports = {
  /** → { defaultMarkupMax, lockMinutes, version }；默认加价上限由老板配置（框架文档 十三.1） */
  settings: () => http.get('/admin/agent-settings', {}, { showError: false }),
  /** { defaultMarkupMax, version, reason } */
  updateSettings: (data) => http.put('/admin/agent-settings', data, { showError: false }),
  /** 申请 { status?, keyword?, page, pageSize } → 当前搜索下的状态笔数与当页资料 */
  applications: (params) => http.get('/admin/agent-applications', params, { showError: false }),
  /** { approve, remark, version, settingsVersion?（默认上限）, markupMax?（老板单独指定）} */
  review: (id, data) => http.post(`/admin/agent-applications/${id}/review`, data, { showError: false }),
  /** 代理 { status?, keyword?, page, pageSize } → 各状态笔数与当页资料，财务仅可查收款人 */
  agents: (params) => http.get('/admin/agents', params, { showError: false }),
  /** 停用/恢复或调整单个代理上限 { status?, markupMax?, reason, version }；权限变更需二次确认 */
  updateAgent: (id, data) => http.patch(`/admin/agents/${id}`, data, { showError: false }),
  /** 代理订单 { status?, keyword?, orderId?, agentId?, page, pageSize } → 订单快照、各状态笔数、服务端时间 */
  orders: (params) => http.get('/admin/agent-orders', params, { showError: false }),
  /** 收益记录 { status?, agentId?, orderId?, keyword?, page, pageSize } → 分页、状态笔数和当前范围的汇总 */
  settlements: params => http.get('/admin/agent-earnings', params, { showError: false }),
  /** { ids } → 由服务端分代理计算已选正向金额、抵扣、净额和核对编号，不标记转账 */
  previewSettlement: ids => http.post('/admin/agent-earnings/preview', { ids }, { showError: false }),
  /** 标记已线下转账 { ids, reason, revision } → { settled, revision }，逐条写审计 */
  settle: data => http.post('/admin/agent-earnings/settle', data, { showError: false }),
  /** { revision } → 仅核对自己提交的转账批次，返回 committed 或 unknown */
  checkSettlement: revision => http.post('/admin/agent-earnings/check', { revision }, { showError: false })
};

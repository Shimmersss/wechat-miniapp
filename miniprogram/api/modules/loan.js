/** 交接不计销售。借入属于外部货权，不开放销售或收费。 */
const { http } = require('../../utils/request');
const quiet = { showError: false };
module.exports = {
  /** → {financialPolicy, supportsPayments, borrowedSalesEnabled, maxItems} */
  options: () => http.get('/loans/options'),
  /** 库存勾选 1～50 个 id → 按原顺序返回仍可出借的设备。 */
  candidates: unitIds => http.post('/loans/candidates', { unitIds }, quiet),
  /** {type, unitIds | devices | codes, id?} → { list, total, page, pageSize, handoverVersion, today } */
  verify: data => http.post('/loans/verify', data, quiet),
  /** {operation, requestKey} → 原操作回执或已封闭的空编号。 */
  reconcile: data => http.post('/loans/reconcile', data, quiet),
  /** {type?, status?, dueAt?, keyword?, page?, pageSize?} → 分页摘要、未还/复检数、七日到期安排。 */
  list: params => http.get('/loans', { ...params, view: 'board' }, quiet),
  /** id → 固定交接快照、本单逐台进度、复检结果、经办记录。 */
  detail: id => http.get(`/loans/${id}`, { view: 'record' }, quiet),
  /** id → { phone }，仅在主动查看或拨打时请求。 */
  contact: id => http.get(`/loans/${id}`, { view: 'contact' }, quiet),
  /** {eventId,unitId?,page?,pageSize?} → 所选交接批次或设备的内部凭证分页。 */
  evidence: (id, data) => http.get(`/loans/${id}/evidence`, data, quiet),
  /** {requestKey,type,counterparty,phone,dueAt,reason,remark?,photos?,unitIds?|devices?,handoverVersion} → 建单回执。 */
  create: data => http.post('/loans', { ...data, view: 'work' }, quiet),
  /** {requestKey,version,reason,items:[{unitId,condition,damage?,photos}]} → 逐台归还回执。 */
  markReturned: (id, data) => http.post(`/loans/${id}/return`, { ...data, view: 'work' }, quiet),
  /** {requestKey,version,reason,unitIds} → 核验实际复检流水后完结回执，不改库存状态。 */
  recheck: (id, data) => http.post(`/loans/${id}/recheck`, { ...data, view: 'work' }, quiet),
  /** {requestKey,version,reason} → 仅老板可作废，按状态还原设备并保留流水与审计。 */
  remove: (id, data) => http.del(`/loans/${id}`, { ...data, view: 'work' }, quiet)
};

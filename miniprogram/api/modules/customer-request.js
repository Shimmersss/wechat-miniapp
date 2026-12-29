/** 每次由服务端核验 consult:manage 与员工身份 */
const { http } = require('../../utils/request');
const options = { showError: false };

module.exports = {
  /** {kind?,status?,keyword?,focus?,date?,view?:'cards',page?,pageSize?} → 授权记录分页，卡片含范围汇总。sold 按关联成交、refund 按关联退款时间查找 */
  list: params => http.get('/customer-requests', params, options),
  /** id → 联系方式、内部跟进时间线、可执行状态、到店选机资格、关联成交和退款登记进度 */
  detail: id => http.get(`/customer-requests/${id}`, { view: 'work' }, options),
  /** {page,pageSize} → 员工专用跟进备注分页，不进入顾客时间线 */
  notes: (id, params) => http.get(`/customer-requests/${id}/notes`, params, options),
  /** {requestKey,version,content} → 新增备注，核对当前状态版本，不更改顾客进度 */
  addNote: (id, data) => http.post(`/customer-requests/${id}/notes`, data, options),
  /** {requestKey,version,status,reason,undoOf?} → {id,status,version}。内部原因只返回获授权员工 */
  updateStatus: (id, data) => http.patch(`/customer-requests/${id}/status`, data, options)
};

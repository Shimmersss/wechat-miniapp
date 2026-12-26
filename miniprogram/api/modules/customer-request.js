/** 每次由服务端核验 consult:manage 与员工身份 */
const { http } = require('../../utils/request');
const options = { showError: false };

module.exports = {
  /** {kind?,status?,keyword?,focus?,date?,view?:'cards',page?,pageSize?} → 授权记录分页，卡片含范围汇总 */
  list: params => http.get('/customer-requests', params, options),
  /** id → 联系方式、内部跟进时间线、可执行状态、是否可开收银单 */
  detail: id => http.get(`/customer-requests/${id}`, {}, options),
  /** {requestKey,version,status,reason,undoOf?} → {id,status,version}。内部原因只返回获授权员工 */
  updateStatus: (id, data) => http.patch(`/customer-requests/${id}/status`, data, options)
};

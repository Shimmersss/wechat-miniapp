/** 供应商档案：仅授权角色可见 */
const { http } = require('../../utils/request');

module.exports = {
  /** { keyword?, active?, page?, pageSize?, view?: cards | options } → { list, total, page, pageSize, counts } */
  list: (params) => http.get('/suppliers', params),
  /** 供应商 ID → 当前资料、版本与授权采购汇总 */
  detail: id => http.get(`/suppliers/${id}`),
  /** { name, contact?, phone?, settle?, note?, active? } → 供应商档案 */
  create: (data) => http.post('/suppliers', data, { loading: true }),
  /** {reason} → {id, deleted}，保留历史引用 */
  remove: (id, data) => http.del(`/suppliers/${id}`, data, { loading: true }),
  /** { version, name, contact?, phone?, settle?, note?, active? } → 当前档案 */
  update: (id, data) => http.put(`/suppliers/${id}`, data, { loading: true })
};

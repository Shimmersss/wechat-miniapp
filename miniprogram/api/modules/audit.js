/** 操作日志只读。服务端核验 audit:view，单条明细另按业务权限和可见字段裁剪。 */
const { http } = require('../../utils/request');

module.exports = {
  /** { actorId?, action?, objectId?, from?, to?, page } → 兼容版分页明细 */
  list: (params) => http.get('/audit-logs', params),
  /** { area?, actorId?, action?, objectId?, requestId?, from?, to?, keyword?, page, pageSize, anchor?, cursor? } → 列表与下一页游标，日期按北京时间 */
  journal: (params) => http.get('/audit-logs', { ...params, view:'journal' }),
  /** id 为十进制文本 → { before, after, reason, related, document, restricted, ... } */
  detail: (id) => http.get('/audit-logs/' + encodeURIComponent(id)),
  /** → { today, actions, actors: [{ id, name, role, status }] }，人员 id 为内部员工编号 */
  filters: () => http.get('/audit-logs/filters')
};

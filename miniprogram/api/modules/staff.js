/** 员工、角色权限与字段可见性（框架文档 需求 1/2）；所有改动须填写原因并写审计，服务端校验 staff:manage */
const { http } = require('../../utils/request');

const quiet = { showError:false };
module.exports = {
  /** {bucket,roleKey?,keyword?,page?,pageSize?} → 员工名册、在职绑定统计、登录日期和手机号尾号 */
  directory: params => http.get('/staff/directory',params,quiet),
  /** id → 员工资料、岗位权限、在修单与可用的交接选项 */
  profile: id => http.get(`/staff/${id}/profile`,{},quiet),
  /** id → 员工联系方式 {phone}，仅主动查看或拨打时调用 */
  contact: id => http.get(`/staff/${id}/contact`,{},quiet),
  /** → {list,canEdit} 各岗位的实际权限、字段、在职、停用及绑定人数 */
  matrix: () => http.get('/roles/matrix',{},quiet),
  /** {operation,staffId?,roleKey?,version?,...} → 影响范围、权限增减及核对版本 */
  preview: data => http.post('/staff/changes/preview',data,quiet),
  /** 预览参数与 {reason,confirmed,reviewVersion,requestKey} → 变更回执，含交接数量 */
  apply: data => http.post('/staff/changes',data,quiet),
  /** {operation,requestKey} → 核对本人原变更，未到达时关闭编号 */
  reconcile: data => http.post('/staff/changes/reconcile',data,quiet),
  /** { status?, roleKey?, keyword?, page } → 分页 [{ id, name, phone, roleKey, roleLabel, status, wechatBound, lastLoginAt, version }] */
  list: (params) => http.get('/staff', params),
  /** { name, phone?, roleKey, reason }；非老板不能添加老板 */
  create: (data) => http.post('/staff', data, { loading: true }),
  /** { name?, roleKey?, status?: active|disabled, reason, version }；不能停用/降级自己，至少保留一名在职老板 */
  update: (id, data) => http.patch(`/staff/${id}`, data, { loading: true }),
  /** { userId, reason, version }；绑定员工本人从登录页复制的编号 */
  bindWechat: (id, data) => http.post(`/staff/${id}/bind-wechat`, data, { loading: true }),
  /** { reason, version }：解绑微信，原微信会话立即失效 */
  unbind: (id, data) => http.post(`/staff/${id}/unbind`, data, { loading: true }),
  /** → { list:[{ key, label, permissions, visibleFields, editable, staffCount, version }], canEdit } */
  roles: () => http.get('/roles'),
  /** 仅老板：{ permissions, visibleFields, reason, version }；老板角色不可编辑 */
  updateRole: (key, data) => http.put(`/roles/${key}`, data, { loading: true })
};

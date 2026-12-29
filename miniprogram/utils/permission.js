/** 前端权限判断：只决定入口和按钮显隐，不能替代服务端授权 */
const { STAFF_ROLES, SENSITIVE_FIELDS } = require('../constants/roles');

function isStaff(user) {
  return !!user && STAFF_ROLES.includes(user.role);
}

function isAgent(user) {
  return !!user && user.role === 'agent' && user.agentStatus === 'active';
}

/** @param {string|string[]} perm 权限点，数组表示满足其一即可 */
function can(user, perm) {
  if (!perm) return true;
  if (!user || !user.permissions) return false;
  const list = Array.isArray(perm) ? perm : [perm];
  return list.some((p) => user.permissions.includes(p));
}

/** 字段是否可见（服务端已裁剪时，字段为 undefined，同样视为不可见） */
function canSeeField(user, field) {
  const roles = SENSITIVE_FIELDS[field];
  if (!roles) return true;
  return !!user && roles.includes(user.role);
}

/** 影响页面授权与可见数据的身份变化必须使旧视图失效，昵称和权限列表顺序不影响授权。 */
function accessKey(user) {
  if (!user) return '';
  const sorted = values => Array.isArray(values) ? values.slice().sort() : [];
  return JSON.stringify([user.id, user.role, user.staffNo, user.storeId, user.agentStatus,
    sorted(user.permissions), sorted(user.visibleFields)]);
}

module.exports = { isStaff, isAgent, can, canSeeField, accessKey };

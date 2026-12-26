const auth = require('./auth');
const { can, isStaff, isAgent } = require('./permission');
const { PERM, ROLE_LABELS } = require('../constants/roles');
const { ROUTES } = require('./router');

function staffEntry(user) {
  if (!isStaff(user)) return ROUTES.LOGIN;
  return can(user, PERM.DASHBOARD_VIEW) ? ROUTES.DASHBOARD : ROUTES.STAFF_PROFILE;
}

// 只接收已登记的员工页面。顾客入口、分享路径和外部地址都不属于员工登录回跳。
function loginTarget(encoded) {
  if (!encoded) return '';
  let value;
  try { value = decodeURIComponent(encoded); } catch (_) { return ''; }
  const path = value.split('?')[0];
  if (!path.startsWith('/packages/staff/') || !Object.values(ROUTES).includes(path)) return '';
  if (/[\u0000-\u001f#]/.test(value) || value.length > 2048) return '';
  return value;
}

function profile(user) {
  const roleLabel = ROLE_LABELS[user?.role] || '顾客';
  return {
    staff: isStaff(user), agent: isAgent(user), roleLabel,
    displayName: user ? user.name || user.nickname || (isStaff(user) ? '门店员工' : '微信用户') : '欢迎光临'
  };
}

function signOut() {
  const staff = isStaff(auth.getCachedUser());
  wx.showModal({
    title: staff ? '退出员工账号' : '退出登录',
    content: staff ? '退出后需重新验证微信身份才能进入经营端。' : '本次对比会清空，收藏和服务记录仍保存在原账号中。',
    confirmText: '退出',
    success: ({ confirm }) => {
      if (confirm) auth.logout().then(ok => {
        if (!ok) wx.showToast({ title: '已退出本机，服务端注销未确认', icon: 'none' });
      });
    }
  });
}

module.exports = { staffEntry, loginTarget, profile, signOut };

/**
 * 登录与身份。
 * - 顾客/同行/代理：需要账号的操作按需调用 wx.login，公开浏览允许匿名。
 * - 员工：由服务端验证微信身份与在职员工绑定，登录后 user.role 为员工角色。
 * user 结构（服务端下发）：
 *   { id, nickname, avatar, role, permissions: string[], agentStatus, storeId, staffNo }
 */
const config = require('../config/index');
const events = require('./events');
const network = require('./network');
const { ROLE_PERMISSIONS } = require('../constants/roles');

const { storageKeys } = config;
let activeLogin;
let sessionRevision = 0;
let activeCheck;
let lastCheck = 0;

function getCachedUser() {
  return wx.getStorageSync(storageKeys.token) && wx.getStorageSync(storageKeys.user) || null;
}

function saveSession({ token, user }) {
  if (token) {
    lastCheck = Date.now();
    wx.setStorageSync(storageKeys.token, token);
  }
  if (user) {
    // 服务端未下发 permissions 时回落到默认角色权限，仅用于显示入口
    if (!user.permissions) user.permissions = ROLE_PERMISSIONS[user.role] || [];
    wx.setStorageSync(storageKeys.user, user);
    const app = getApp();
    if (app) app.globalData.user = user;
  }
  events.emit('auth:changed', user);
  return user;
}

function wxCode() {
  return new Promise((resolve, reject) => {
    wx.login({ success: (res) => (res.code ? resolve(res.code) : reject(new Error('wx.login 无 code'))), fail: reject });
  });
}

function ensureWechatSession(isCurrent) {
  if (wx.getStorageSync(storageKeys.token))
    return Promise.resolve();
  return silentLogin(isCurrent);
}

/** 静默登录，多处并发调用时只发一次 */
function silentLogin(isCurrent) {
  // 切回页面主动登录时，不等待上次访问尚未返回的登录结果。
  if (activeLogin && (!activeLogin.isCurrent || activeLogin.isCurrent())) return activeLogin.promise;
  const api = require('../api/index');
  const revision = sessionRevision;
  const login = activeLogin = { isCurrent };
  login.promise = wxCode()
    .then((code) => api.auth.wxLogin({ code }))
    .then((session) => {
      if (activeLogin !== login || revision !== sessionRevision || (isCurrent && !isCurrent()))
        throw new Error('登录状态已变化，请重试');
      return saveSession(session);
    })
    .finally(() => { if (activeLogin === login) activeLogin = null; });
  return login.promise;
}

/** 员工凭已绑定的微信身份登录。 */
async function staffLogin() {
  const revision = ++sessionRevision;
  activeLogin = null;
  const api = require('../api/index');
  const code = await wxCode();
  const session = await api.auth.staffWechatLogin({ code });
  if (revision !== sessionRevision) throw new Error('登录操作已失效，请重试');
  return saveSession(session);
}

async function refreshMe(isCurrent) {
  const epoch = network.epoch();
  const current = () => !network.changed(epoch) && (!isCurrent || isCurrent());
  if (network.offline()) throw new Error('请联网后核对登录状态');
  await ensureWechatSession(current);
  if (!current()) throw new Error('登录状态已变化，请重试');
  const revision = sessionRevision;
  const token = wx.getStorageSync(storageKeys.token);
  try {
    const user = await checkSession(true, isCurrent);
    if (!user || !current() || revision !== sessionRevision || token !== wx.getStorageSync(storageKeys.token))
      throw new Error('登录状态已变化，请重试');
    return user;
  } catch (error) {
    if (Number(error.code) === 401 && current() && sessionRevision === revision + 1 && !wx.getStorageSync(storageKeys.token))
      return silentLogin(current);
    throw error;
  }
}

function endSession(reason) {
  sessionRevision += 1;
  lastCheck = 0;
  activeCheck = null;
  activeLogin = null;
  wx.removeStorageSync(storageKeys.token);
  wx.removeStorageSync(storageKeys.user);
  const app = getApp();
  if (app) app.globalData.user = null;
  events.emit('auth:changed', null, reason);
}

function logout() {
  // 请求已捕获当前令牌。本地立即撤下受限页面，迟到的响应不能注销新会话。
  const result = require('../api/index').auth.logout().then(() => true, () => false);
  endSession('logout');
  return result;
}

/** 仅复核现有会话，绝不在经营端自动切换到顾客身份。 */
function verifySession(force = false) {
  return checkSession(force);
}

function checkSession(force, isCurrent) {
  const token = wx.getStorageSync(storageKeys.token);
  if (!token || network.offline()) return Promise.resolve(null);
  const epoch = network.epoch();
  // 代理入口的请求随本次访问结束失效，后续受限页不能等待该入口的旧结果。
  if (activeCheck?.token === token && activeCheck.epoch === epoch && !activeCheck.isCurrent) return activeCheck.promise;
  if (!force && Date.now() - lastCheck < 60000) return Promise.resolve(getCachedUser());
  const check = activeCheck = { token, epoch, isCurrent };
  const revision = sessionRevision;
  check.promise = require('../api/index').auth.me().then(user => {
    if (activeCheck !== check || (isCurrent && !isCurrent())) return null;
    if (network.changed(epoch) || revision !== sessionRevision || token !== wx.getStorageSync(storageKeys.token)) return null;
    lastCheck = Date.now();
    if (JSON.stringify(user) !== JSON.stringify(getCachedUser())) saveSession({ user });
    return user;
  }).finally(() => { if (activeCheck === check) activeCheck = null; });
  return check.promise;
}

network.listen(offline => { if (offline) lastCheck = 0; });
events.on('auth:expired', () => endSession('expired'));
events.on('auth:verify', () => verifySession(true).catch(() => null));

module.exports = { getCachedUser, silentLogin, ensureWechatSession, staffLogin, refreshMe, verifySession, logout, saveSession };

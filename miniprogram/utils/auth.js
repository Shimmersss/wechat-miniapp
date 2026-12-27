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
let loginPromise = null;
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

function ensureWechatSession() {
  if (wx.getStorageSync(storageKeys.token))
    return Promise.resolve();
  return silentLogin();
}

/** 静默登录，多处并发调用时只发一次 */
function silentLogin() {
  if (loginPromise) return loginPromise;
  const api = require('../api/index');
  const revision = sessionRevision;
  const operation = wxCode()
    .then((code) => api.auth.wxLogin({ code }))
    .then((session) => {
      if (revision !== sessionRevision) throw new Error('登录状态已变化，请重试');
      return saveSession(session);
    })
    .finally(() => { if (loginPromise === operation) loginPromise = null; });
  loginPromise = operation;
  return operation;
}

/** 员工凭已绑定的微信身份登录。 */
async function staffLogin() {
  const revision = ++sessionRevision;
  loginPromise = null;
  const api = require('../api/index');
  const code = await wxCode();
  const session = await api.auth.staffWechatLogin({ code });
  if (revision !== sessionRevision) throw new Error('登录操作已失效，请重试');
  return saveSession(session);
}

async function refreshMe() {
  const api = require('../api/index');
  await ensureWechatSession();
  const revision = sessionRevision;
  const token = wx.getStorageSync(storageKeys.token);
  let user;
  try {
    user = await api.auth.me();
  } catch (error) {
    if (Number(error.code) === 401 && sessionRevision === revision + 1 && !wx.getStorageSync(storageKeys.token))
      return silentLogin();
    throw error;
  }
  if (revision !== sessionRevision || token !== wx.getStorageSync(storageKeys.token))
    throw new Error('登录状态已变化，请重试');
  return saveSession({ user });
}

function endSession(reason) {
  sessionRevision += 1;
  lastCheck = 0;
  activeCheck = null;
  loginPromise = null;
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
  const token = wx.getStorageSync(storageKeys.token);
  if (!token || network.offline()) return Promise.resolve(null);
  const epoch = network.epoch();
  if (activeCheck?.token === token && activeCheck.epoch === epoch) return activeCheck.promise;
  if (!force && Date.now() - lastCheck < 60000) return Promise.resolve(getCachedUser());
  const check = activeCheck = { token, epoch };
  const revision = sessionRevision;
  check.promise = require('../api/index').auth.me().then(user => {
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

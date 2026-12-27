const config = require('../config/index');
const { storeTime } = require('./format');
const { isStaff, can } = require('./permission');
const { PERM } = require('../constants/roles');
const events = require('./events');

// 本地仅存本账号的回执核对编号。没有回执时不重复发送写入请求。
function storageKey(user) {
  return ['settlement_v1', config.backend, config.gatewayBaseUrl, user.id].map(encodeURIComponent).join(':');
}
function pending(user) {
  if (!user?.id || !isStaff(user) || !can(user,PERM.AGENT_SETTLE)) return null;
  const row = wx.getStorageSync(storageKey(user));
  if (!row) return null;
  if (!/^[0-9a-f]{64}$/.test(row.revision) || !Number.isFinite(row.at)) throw Error('核对编号无法读取，请先核实已转账列表');
  return { revision: row.revision, time: storeTime(row.at), number: row.revision.slice(-10).toUpperCase() };
}
function remember(user, revision) {
  if (!isStaff(user) || !can(user,PERM.AGENT_SETTLE) || wx.getStorageSync(config.storageKeys.user)?.id !== user.id) throw Error('当前登录身份已变化');
  if (pending(user)) throw Error('已有一笔转账标记等待核实');
  try {
    wx.setStorageSync(storageKey(user), { revision, at: Date.now() });
    if (pending(user)?.revision === revision) {
      events.emit('work:pending',user.id);
      return;
    }
  } catch (_) {}
  throw Error('无法保存核对编号，尚未提交，请检查本机存储空间');
}
function forget(user, revision) {
  try {
    if (pending(user)?.revision === revision) {
      wx.removeStorageSync(storageKey(user));
      if (pending(user)?.revision === revision) return false;
      events.emit('work:pending',user.id);
    }
    return true;
  } catch (_) { return false; }
}

module.exports = { pending, remember, forget };

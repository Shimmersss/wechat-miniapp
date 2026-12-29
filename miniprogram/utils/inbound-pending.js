// 单台、批量共用一个待核对入口，换页或切换方式都不能绕过未决提交。
// 只保存核对编号与用于匹配手存草稿的时间，不落盘串码、成本、图片或单据内容。
const config = require('../config/index');
const { isStaff, can } = require('./permission');
const { PERM } = require('../constants/roles');
const events = require('./events');
const { date } = require('./format');

let sequence = 0;
function keyFor(user) {
  if (!user?.id || !isStaff(user) || !can(user, PERM.INBOUND) || !can(user, PERM.ACCEPTANCE)) return '';
  return ['inbound_pending_v1', config.env, config.backend, config.gatewayBaseUrl, user.id]
    .map(encodeURIComponent).join(':');
}

function read(user) {
  const key = keyFor(user);
  const row = key && wx.getStorageSync(key);
  if (!row) return null;
  if (!['single','batch'].includes(row.kind) || !Number.isFinite(row.at) ||
      !/^[a-zA-Z0-9_-]{10,80}$/.test(row.requestKey || '')) {
    throw new Error('核对记录不完整，请先核实库存流水');
  }
  return { kind: row.kind, at: row.at, requestKey: row.requestKey, draftAt: row.draftAt || 0, time: date(row.at) };
}

function begin(user, batch, draftAt) {
  const key = keyFor(user);
  if (!key || wx.getStorageSync(config.storageKeys.user)?.id !== user.id) throw Error('当前账号无法验收入库');
  if (read(user)) throw Error('还有一笔入库待核对');
  const at = Date.now();
  const requestKey = ['stock', at, ++sequence, Math.random().toString(36).slice(2), Math.random().toString(36).slice(2)].join('_');
  try {
    wx.setStorageSync(key, { kind: batch ? 'batch' : 'single', at, requestKey, draftAt: draftAt || 0 });
    const stored = read(user);
    if (stored?.requestKey === requestKey) {
      events.emit('inbound:pending', user.id);
      return stored;
    }
  } catch (_) {}
  throw Error('无法保存核对编号，本次未提交。请检查本机存储空间');
}

function finish(user, row) {
  try {
    if (read(user)?.requestKey === row.requestKey) wx.removeStorageSync(keyFor(user));
    events.emit('inbound:pending', user.id);
    return !read(user);
  } catch (_) { return false; }
}

function complete(result) {
  return !!(Number.isInteger(result?.created) && result.created >= 1 && result.created <= 100 &&
    Array.isArray(result.ids) && result.ids.length === result.created && new Set(result.ids).size === result.created &&
    result.ids.every(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)));
}

module.exports = { read, begin, finish, complete };

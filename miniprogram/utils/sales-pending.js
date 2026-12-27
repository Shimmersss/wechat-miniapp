// 在发出写请求前持久化核对编号。不开启自动重试，也不把表单、顾客或收款资料落到本机。
const config = require('../config/index');
const { can, isStaff } = require('./permission');
const { PERM } = require('../constants/roles');
const { storeTime } = require('./format');
const { confirmSensitive } = require('./confirm');
const events = require('./events');

const permissions = { sale: PERM.SALES_CREATE, refund: PERM.REFUND };
const orderPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
let seq = 0;

function keyFor(user, kind) {
  if (!user?.id || !permissions[kind] || !isStaff(user) || !can(user, permissions[kind])) return '';
  return ['sales_pending_v1', config.env, config.backend, config.gatewayBaseUrl, user.id, kind]
    .map(encodeURIComponent).join(':');
}

function read(user, kind) {
  const key = keyFor(user, kind);
  if (!key) return null;
  const row = wx.getStorageSync(key);
  if (!row) return null;
  if (row.kind !== kind || !/^[A-Za-z0-9_-]{10,80}$/.test(row.requestKey) ||
      !Number.isFinite(row.at) || (kind === 'refund' && !orderPattern.test(row.orderId))) {
    throw new Error('本机核对记录不完整，请先在销售总表核实账目');
  }
  return { kind, requestKey: row.requestKey, at: row.at, time: storeTime(row.at),
    ...(kind === 'refund' ? { orderId: row.orderId } : {}) };
}

function begin(user, kind, orderId) {
  const key = keyFor(user, kind);
  if (!key || wx.getStorageSync(config.storageKeys.user)?.id !== user.id) throw new Error('账号已变化，请重新登录');
  if (read(user, kind)) throw new Error('还有一笔操作待核对，请先核对结果');
  if (kind === 'refund' && !orderPattern.test(orderId)) throw new Error('销售单编号无效');
  const at = Date.now();
  const requestKey = [kind, at, ++seq, Math.random().toString(36).slice(2), Math.random().toString(36).slice(2)].join('_');
  try {
    wx.setStorageSync(key, { kind, requestKey, at, ...(kind === 'refund' ? { orderId } : {}) });
    const row = read(user, kind);
    if (row?.requestKey === requestKey) {
      events.emit('sales:pending', user.id);
      return row;
    }
  } catch (_) {}
  throw new Error('无法保存核对编号，本次未提交。请检查本机存储空间');
}

// 旧页面延迟返回时，不清理另一笔请求的编号。
function finish(user, row) {
  try {
    if (read(user, row.kind)?.requestKey === row.requestKey) {
      wx.removeStorageSync(keyFor(user, row.kind));
      events.emit('sales:pending', user.id);
    }
    return true;
  } catch (_) {
    // 已拿到服务端结果，本机异常不能把成功变成失败。残留编号下次仍可安全核对。
    return false;
  }
}

function rejected(error) {
  return [400, 401, 403, 404, 409, 410, 413, 422, 429].includes(Number(error?.code));
}

async function check(user, row, reconcile, active = () => true) {
  if (!row || read(user, row.kind)?.requestKey !== row.requestKey) throw new Error('记录已变化，请重新进入页面');
  const refund = row.kind === 'refund';
  const confirm = await confirmSensitive({
    title: refund ? '核对退款结果' : '核对开单结果',
    content: '已入账会显示原销售单。未入账将结束这次提交，不会再次收款或退款。',
    needReason: true, confirmText: '核对'
  });
  if (!confirm.confirmed || !active()) return null;
  if (wx.getStorageSync(config.storageKeys.user)?.id !== user.id) throw new Error('账号已变化，请重新登录');
  if (read(user, row.kind)?.requestKey !== row.requestKey) throw new Error('记录已变化，请重新进入页面');
  const result = await reconcile({
    kind: row.kind, requestKey: row.requestKey, ...(refund ? { orderId: row.orderId } : {}),
    reason: confirm.reason
  });
  if (result?.state !== 'closed' && !(result?.state === 'committed' && orderPattern.test(result.orderId)
      && (!refund || result.orderId === row.orderId))) throw new Error('未能确认结果，请重新核对');
  finish(user, row);
  return result;
}

module.exports = { keyFor, read, begin, finish, rejected, check };

// 只保留编号、类型与时间。客户资料和咨询内容不写入本地存储。
const config = require('../config/index');
const { KIND_LABELS } = require('../constants/customer-requests');
const { storeTime } = require('./format');
const { getCachedUser } = require('./auth');
const api = require('../api/index');
let next = 0;
const validId = id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const validKind = kind => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KIND_LABELS, kind);
const keyFor = actor => ['contact_receipt_v1', config.backend, config.gatewayBaseUrl, actor.id].map(encodeURIComponent).join(':');

function read(actor) {
  if (!actor?.id) return null;
  const value = wx.getStorageSync(keyFor(actor));
  if (!value) return null;
  if (!validKind(value.kind) || !/^[\w-]{10,100}$/.test(value.requestKey) || !Number.isFinite(value.at))
    throw Error('核对编号损坏，请先查看我的记录');
  return {
    requestKey: value.requestKey, kind: value.kind, label: KIND_LABELS[value.kind], time: storeTime(value.at)
  };
}

function begin(actor, kind) {
  if (!validKind(kind) || !actor?.id || actor.id !== getCachedUser()?.id) throw Error('登录身份变更，请重新核对');
  if (read(actor)) throw Error('还有一次提交等待核对');
  const at = Date.now();
  const requestKey = 'contact_' + at + '_' + ++next + '_' + Math.random().toString(36).slice(2);
  try {
    wx.setStorageSync(keyFor(actor), { kind, at, requestKey });
    const row = read(actor);
    if (row?.requestKey === requestKey) return row;
  } catch (_) {}
  throw Error('未能保存核对编号，尚未提交。请检查本机存储空间。');
}

function clear(actor, requestKey) {
  try {
    if (actor && read(actor)?.requestKey === requestKey) wx.removeStorageSync(keyFor(actor));
  } catch (_) {
    // 清理失败时，重新进入可继续拿原编号查询结果。
  }
}

async function check(actor, row) {
  if (!actor?.id || getCachedUser()?.id !== actor.id || !row || read(actor)?.requestKey !== row.requestKey)
    throw Error('核对记录已变化，请刷新');
  const reply = await api.shop.reconcileContact(row.requestKey);
  if (reply?.state !== 'closed' && (reply?.state !== 'committed' || !validId(reply.id) || reply.kind !== row.kind))
    throw Error('核对结果不完整，请稍后重试');
  clear(actor, row.requestKey);
  return reply;
}

module.exports = { read, begin, clear, check, validId, validKind };

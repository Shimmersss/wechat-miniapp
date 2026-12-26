const config = require('../config/index');
const { isStaff, can } = require('./permission');
const { PERM } = require('../constants/roles');
const { storeTime } = require('./format');
const api = require('../api/index');

const titles = {
  'sessions.create': '开启盘点', 'sessions.scan': '盘点扫码', 'sessions.undo': '撤销扫码',
  'sessions.close': '结束盘点', 'sessions.cancel': '作废盘点单', 'records.resolve': '处理盘点差异'
};
const isId = value => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
let serial = 0;

function keyFor(user) {
  if (!user?.id || !isStaff(user) || !can(user, PERM.STOCKTAKE) || !can(user, PERM.INVENTORY_VIEW)) return '';
  return ['stocktake_pending_v1', config.env, config.backend, config.gatewayBaseUrl, user.id].map(encodeURIComponent).join(':');
}
function read(user) {
  const key = keyFor(user);
  const row = key && wx.getStorageSync(key);
  if (!row) return null;
  if (!Object.keys(titles).includes(row.operation) || !Number.isFinite(row.at) ||
      !/^[a-zA-Z0-9_-]{10,80}$/.test(row.requestKey) || (row.operation !== 'sessions.create' && !isId(row.id)))
    throw Error('盘点核对信息不完整，请先核实原单');
  return { ...row, label: titles[row.operation], time: storeTime(row.at, 'MM-DD HH:mm') };
}
function finish(user, row) {
  if (read(user)?.requestKey === row.requestKey) wx.removeStorageSync(keyFor(user));
  if (read(user)?.requestKey === row.requestKey) throw Error('本机记录无法清除，请重新核对');
}
function accept(user, row, result) {
  const op = row.operation;
  const validId = op === 'sessions.create' ? isId(result?.sessionId)
    : op === 'records.resolve' ? result?.reportId === row.id && isId(result?.resolutionId)
    : result?.sessionId === row.id;
  if (!validId || result?.operation !== op ||
    op === 'sessions.scan' && (!Array.isArray(result.list) || !result.list.length ||
      !result.list.every(x => isId(x?.scanId) && ['duplicate','matched','unknown','out_of_scope'].includes(x.result))) ||
    op === 'sessions.close' && !isId(result.reportId) ||
    op === 'sessions.cancel' && result.cancelled !== true || op === 'sessions.undo' && !result.reversed)
    throw Error('盘点回执不完整，请核对原操作');
  finish(user, row);
  return result;
}

// 只保存操作种类、单号、请求编号和时间。退出页面后不保留用户扫入的条码或备注。
async function write(user, operation, id, attempt) {
  const key = keyFor(user);
  if (!key || wx.getStorageSync(config.storageKeys.user)?.id !== user.id) throw Error('请重新登录后核对');
  if (read(user)) throw Error('有待核对的盘点操作');
  const at = Date.now();
  const requestKey = ['take', at, ++serial, Math.random().toString(36).slice(2), Math.random().toString(36).slice(2)].join('_');
  const row = { operation, id, at, requestKey };
  try {
    wx.setStorageSync(key, row);
    if (read(user)?.requestKey !== requestKey) throw Error();
  } catch (_) { throw Error('无法保存核对编号，操作未发送，请检查本机存储空间'); }
  try {
    const result = await attempt({ view: 'work', requestKey });
    return accept(user, row, result);
  } catch (error) {
    if ([400,403,404,409,413,422].includes(Number(error.code))) finish(user, row);
    throw error;
  }
}
async function check(user, row) {
  const result = await api.inventory.checkStocktake({ operation: row.operation, requestKey: row.requestKey });
  if (result?.state === 'committed') return accept(user, row, result);
  if (result?.state !== 'closed') throw Error('原操作尚未确认，请稍后再核对');
  finish(user, row);
  return null;
}

module.exports = { keyFor, read, write, check, isId };

// 持久化最小核对信息。写入前验证登录和本机存储，收不到可验证的回执时只查原提交。
const config = require('../config/index');
const events = require('./events');
const { isStaff } = require('./permission');
const { storeTime } = require('./format');

const isId = value => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
let serial = 0;

function operations({ name, keyPrefix, titles, allowed, needsId, valid, reconcile }) {
  function keyFor(user) {
    if (!user?.id || !isStaff(user) || !allowed(user)) return '';
    return [keyPrefix + '_pending_v1',config.env,config.backend,config.gatewayBaseUrl,user.id].map(encodeURIComponent).join(':');
  }
  function validate(row) {
    if (!Object.keys(titles).includes(row.operation) || !Number.isFinite(row.at) ||
        !/^[a-zA-Z0-9_-]{10,80}$/.test(row.requestKey) || needsId(row.operation) && !isId(row.id))
      throw Error(name + '核对信息不完整，请先核实原单');
  }
  function read(user) {
    const key = keyFor(user);
    const row = key && wx.getStorageSync(key);
    if (!row) return null;
    validate(row);
    return { ...row, label: titles[row.operation], time: storeTime(row.at, 'MM-DD HH:mm') };
  }
  function finish(user, row) {
    if (read(user)?.requestKey === row.requestKey) wx.removeStorageSync(keyFor(user));
    if (read(user)?.requestKey === row.requestKey) throw Error('本机记录无法清除，请重新核对');
    events.emit('work:pending', user.id);
  }
  function accept(user, row, result) {
    if (result?.operation !== row.operation || !valid(result, row))
      throw Error(name + '回执不完整，请核对原操作');
    finish(user, row);
    return result;
  }
  function currentKey(user) {
    const key = keyFor(user);
    if (!key || wx.getStorageSync(config.storageKeys.user)?.id !== user.id) throw Error('请重新登录后核对');
    return key;
  }
  async function write(user, operation, id, attempt) {
    const key = currentKey(user);
    if (read(user)) throw Error('有待核对的' + name + '操作');
    const at = Date.now();
    const requestKey = [keyPrefix, at, ++serial, Math.random().toString(36).slice(2), Math.random().toString(36).slice(2)].join('_');
    const row = { operation, id: needsId(operation) ? id : '', at, requestKey };
    validate(row);
    try {
      wx.setStorageSync(key, row);
      if (read(user)?.requestKey !== requestKey) throw Error();
    } catch (_) { throw Error('无法保存核对编号，操作未发送，请检查本机存储空间'); }
    try {
      const result = await attempt({ view: 'work', requestKey });
      return accept(user, row, result);
    } catch (error) {
      if ([400,403,404,409,413,422].includes(Number(error.code))) finish(user, row);
      else events.emit('work:pending', user.id);
      throw error;
    }
  }
  async function check(user, row) {
    currentKey(user);
    if (read(user)?.requestKey !== row.requestKey) throw Error('原提交已核对，请刷新');
    const result = await reconcile({ operation: row.operation, requestKey: row.requestKey });
    if (result?.state === 'committed') return accept(user, row, result);
    if (result?.state !== 'closed') throw Error('原操作尚未确认，请稍后再核对');
    finish(user, row);
    return null;
  }
  return { keyFor, read, write, check, isId };
}
module.exports = { operations, isId };

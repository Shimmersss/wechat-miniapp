/** 访问统计独立于页面请求。只记录匿名 ID、渠道、页面、设备 ID 和事件名。 */
const { storageKeys } = require('../config/index');
const channel = require('./channel');
const key = storageKeys.visitorId + ':outbox:v1';
const BATCH = 100;
const THRESHOLD = 30;
const MAX_PENDING = 1500;
let sequence = 0, pending, sending, again = false;

function visitorId() {
  let id = wx.getStorageSync(storageKeys.visitorId);
  if (!id) {
    id = 'v_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    wx.setStorageSync(storageKeys.visitorId, id);
  }
  return id;
}

function queue() {
  if (!pending) {
    pending = [];
    try {
      const stored = wx.getStorageSync(key);
      if (Array.isArray(stored)) pending = stored.filter(e => e && e.eventId && e.visitorId);
    } catch (_) { /* 存储不可用时保留内存队列 */ }
  }
  return pending;
}

function persist() {
  try {
    if (pending.length) wx.setStorageSync(key, pending);
    else wx.removeStorageSync(key);
  } catch (_) { /* 上报异常不能阻塞页面 */ }
}

function enqueue(type, label, extra) {
  try {
    // 与后端 analytics-routes 的规则一致，不为员工操作或登录页单独唤醒数据库。
    if (type === 'pv' && (label.startsWith('packages/staff/') || label === 'pages/login/index')) return;
    if (channel.isPreview()) return;
    const items = queue();
    const item = {
      visitorId: visitorId(), sourceShareId: channel.getHeaderValue() || '',
      eventId: 'evt_' + Date.now() + '_' + ++sequence + '_' + Math.random().toString(36).slice(2),
      type, ...(type === 'pv' ? { route: label } : { name: label }),
      ...(extra?.unitId ? { unitId: extra.unitId } : {}),
    };
    items.push(item);
    if (items.length > MAX_PENDING) items.splice(0, items.length - MAX_PENDING);
    persist();
    if (items.length >= THRESHOLD) flush();
  } catch (_) { /* 微信本地存储错误不影响业务 */ }
}

async function drain() {
  const api = require('../api/index');
  const groups = new Map();
  for (const row of queue()) {
    const group = JSON.stringify([row.visitorId, row.sourceShareId]);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(row);
  }
  let failed = false;
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += BATCH) {
      const batch = group.slice(i, i + BATCH);
      const { visitorId, sourceShareId } = batch[0];
      const events = batch.map(({ visitorId, sourceShareId, ...event }) => event);
      try {
        const result = await api.visit.report({ visitorId, events }, sourceShareId);
        if (result.accepted + result.ignored !== batch.length) throw new Error('上报未确认');
        const sent = new Set(batch.map(row => row.eventId));
        pending = pending.filter(row => !sent.has(row.eventId));
        persist();
      } catch (_) {
        failed = true;
        break;
      }
    }
  }
  return !failed;
}

function flush() {
  if (require('./network').offline()) return Promise.resolve();
  if (sending) { again = true; return sending; }
  if (!queue().length) return Promise.resolve();
  sending = (async () => {
    do {
      again = false;
      if (!await drain()) break;
    } while (again && pending.length);
  })().catch(() => {}).finally(() => { sending = null; });
  return sending;
}

module.exports = {
  pageView: (route, extra) => enqueue('pv', route, extra),
  event: (name, extra) => enqueue('event', name, extra),
  flush,
};

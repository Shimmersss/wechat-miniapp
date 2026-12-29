/** 访问统计独立于页面请求。只记录匿名 ID、渠道、页面、设备 ID 和事件名。 */
const { storageKeys } = require('../config/index');
const channel = require('./channel');
const key = storageKeys.visitorId + ':outbox:v1';
const BATCH = 100;
const THRESHOLD = 30;
const MAX_PENDING = 1500;
// 小队列沿用原数组。积压后只写最近一段，每 50 条合回主键，避免每次翻页都同步写上千条。
const tailKey = key + ':tail';
const SEGMENT = 50;
let sequence = 0, pending = [], restored = false, sending, again = false, retryAfter = 0;
let anchor, tail = [];

function visitorId() {
  let id = wx.getStorageSync(storageKeys.visitorId);
  if (!id) {
    id = 'v_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    wx.setStorageSync(storageKeys.visitorId, id);
  }
  return id;
}

function queue() {
  if (restored) return pending;
  try {
    const stored = wx.getStorageSync(key);
    const valid = e => e && e.eventId && e.visitorId;
    const base = Array.isArray(stored) ? stored.filter(valid).slice(-MAX_PENDING) : [];
    if (base.length >= THRESHOLD) {
      anchor = base[base.length - 1].eventId;
      const saved = wx.getStorageSync(tailKey);
      // 先写主键再清尾段。即使两次操作间小程序退出，旧尾段也不能拼在新锚点后。
      if (saved && saved.after === anchor && Array.isArray(saved.items))
        tail = saved.items.filter(valid).slice(-SEGMENT);
    }
    const added = pending.length;
    pending = base.concat(tail, pending).slice(-MAX_PENDING);
    restored = true;
    if (added) persist();
  } catch (_) { /* 暂时只在内存追加，下次先重读，不能覆盖还没读到的记录 */ }
  return pending;
}

function persist() {
  if (!restored) return;
  try {
    if (pending.length) wx.setStorageSync(key, pending.slice());
    else wx.removeStorageSync(key);
    anchor = pending.length >= THRESHOLD ? pending[pending.length - 1].eventId : null;
    const dirty = tail.length;
    tail = [];
    if (dirty) wx.removeStorageSync(tailKey);
  } catch (_) {
    // 主键写入失败后不能再以旧锚点追加，下一次从内存中的完整队列重试。
    anchor = null;
  }
}

function append(item) {
  if (!restored) return;
  if (anchor && tail.length < SEGMENT - 1) {
    tail.push(item);
    try {
      wx.setStorageSync(tailKey, { after: anchor, items: tail.slice() });
      return;
    } catch (_) { /* 单独的尾段写入失败时尝试保存完整数组 */ }
  }
  persist();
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
    append(item);
    if (items.length >= THRESHOLD && Date.now() >= retryAfter) flush();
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
      if (!await drain()) {
        // 统计服务暂不可用时不在每次翻页重发。重连、退到后台等主动 flush 仍立即尝试。
        retryAfter = Date.now() + 15000;
        break;
      }
      retryAfter = 0;
    } while (again && pending.length);
  })().catch(() => {}).finally(() => { sending = null; });
  return sending;
}

module.exports = {
  pageView: (route, extra) => enqueue('pv', route, extra),
  event: (name, extra) => enqueue('event', name, extra),
  flush,
};

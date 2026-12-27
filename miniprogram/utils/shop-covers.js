/** 同一批滑入屏幕的失效封面合并核验。队列只保留在途请求，换人或换分享立即废弃旧结果。 */
const api = require('../api/index');
const { context } = require('./shop-selection');
const events = require('./events');

const pending = new Map();
let queue = [];
const MAX = 24;

async function request(scope, shareId, jobs) {
  const current = () => {
    try {
      const active = context();
      return scope === active.key && shareId === active.shareId;
    } catch (_) { return false; }
  };
  const results = new Map();
  try {
    if (!current()) return;
    const reply = await api.shop.covers(jobs.map(job => job.id), shareId);
    if (!current()) return;
    for (const unit of reply.list) results.set(unit.id, unit);
    events.emit('shop:covers', { shareId, stamp: reply.stamp });
  } catch (error) {
    if (current() && [401,403,404,410].includes(error.code)) events.emit('shop:covers', { shareId, unavailable: true });
  } finally {
    // 消息处理器可能同步换渠道，分发前重新核对。循环中没有异步边界，无需逐张跨层读取本机存储。
    const deliver = current();
    for (const job of jobs) {
      pending.delete(job.key);
      job.resolve(deliver ? results.get(job.id) || null : null);
    }
  }
}

function flush() {
  const jobs = queue;
  queue = [];
  const grouped = new Map();
  for (const job of jobs) {
    if (!grouped.has(job.scope)) grouped.set(job.scope, []);
    grouped.get(job.scope).push(job);
  }
  for (const [scope, group] of grouped) {
    for (let i = 0; i < group.length; i += MAX) request(scope, group[0].shareId, group.slice(i, i + MAX));
  }
}

function renew(id) {
  let active;
  try { active = context(); } catch (_) { return Promise.resolve(null); }
  const { key: scope, shareId } = active;
  const key = JSON.stringify([scope, id]);
  if (pending.has(key)) return pending.get(key);
  const result = new Promise(resolve => {
    if (!queue.length) setTimeout(flush, 55);
    queue.push({ id, key, scope, shareId, resolve });
  });
  pending.set(key, result);
  return result;
}

module.exports = { renew };

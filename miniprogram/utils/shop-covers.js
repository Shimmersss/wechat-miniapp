/** 同一批滑入屏幕的失效封面合并核验。队列只保留在途请求，换人或换分享立即废弃旧结果。 */
const api = require('../api/index');
const channel = require('./channel');
const { identity } = require('./shop-selection');
const events = require('./events');

const pending = new Map();
let queue = [];
const MAX = 24;

async function request(scope, shareId, jobs) {
  const current = () => scope === identity() && shareId === channel.getHeaderValue();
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
    for (const job of jobs) {
      pending.delete(job.key);
      job.resolve(current() ? results.get(job.id) || null : null);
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
  const scope = identity(), shareId = channel.getHeaderValue();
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

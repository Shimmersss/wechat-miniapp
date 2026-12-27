const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../miniprogram/utils/track'), 'utf8');
const key = 'vid:outbox:v1';
const tail = key + ':tail';
const client = () => ({
  store: new Map([['vid', 'visitor-a']]), calls: [], bytes: 0, offline: true, source: '', now: 10000
});

function start(state) {
  const wx = {
    getStorageSync(k) {
      if (k === state.unreadable) throw Error('暂时无法读取');
      return structuredClone(state.store.get(k));
    },
    setStorageSync(k, value) {
      if (k === state.unwritable) throw Error('本机不可写');
      state.bytes += Buffer.byteLength(JSON.stringify(value));
      state.store.set(k, structuredClone(value));
    },
    removeStorageSync(k) {
      if (k === state.stuck) throw Error('删除未完成');
      state.store.delete(k);
    }
  };
  const modules = {
    '../config/index': { storageKeys: { visitorId: 'vid' } },
    './channel': { isPreview: () => state.preview, getHeaderValue: () => state.source },
    './network': { offline: () => state.offline },
    '../api/index': { visit: { report(data, share) {
      const call = structuredClone({ ...data, share });
      state.calls.push(call);
      return state.onRequest?.(call) ?? { accepted: data.events.length, ignored: 0 };
    } } }
  };
  const sandbox = { module: { exports: {} }, require: id => modules[id], wx, Date: { now: () => state.now } };
  vm.runInNewContext(source, sandbox);
  return sandbox.module.exports;
}

function visit(api, start, end) {
  for (let i = start; i < end; i++) api.pageView('packages/shop/detail/index', { unitId: 'device-' + i });
}

test('离线积压按段追加，重启后按原顺序上报最后 1500 条，每批最多 100 条', async () => {
  const state = client();
  const a = start(state);
  a.pageView('packages/staff/pos/index');
  a.pageView('pages/login/index');
  state.preview = true;
  a.event('preview');
  assert.equal(state.bytes, 0);
  state.preview = false;
  visit(a, 0, 1517);
  assert.ok(state.bytes < 18 * 1024 * 1024, '离线浏览不应逐次写回整个积压队列');
  assert.equal(state.store.get(tail).items.length, 37);
  assert.equal(state.calls.length, 0);
  state.offline = false;
  await start(state).flush();
  assert.equal(state.calls.length, 15);
  const rows = state.calls.flatMap(x => x.events);
  assert.equal(new Set(rows.map(x => x.eventId)).size, 1500);
  assert.deepEqual(rows.map(x => x.unitId), Array.from({ length: 1500 }, (_, i) => 'device-' + (i + 17)));
  assert.ok(state.calls.every(x => x.visitorId === 'visitor-a' && !x.share && x.events.length === 100));
  assert.equal(state.store.has(key), false);
  assert.equal(state.store.has(tail), false);
});

test('兼容旧版数组，部分接收后仅重试未确认的访客及渠道，保留每条事件号', async () => {
  const state = client();
  state.store.set(key, Array.from({ length: 115 }, (_, i) => ({
    visitorId: 'visitor-b', eventId: 'old-' + i, sourceShareId: 'old', type: 'event', name: 'product.open'
  })));
  state.source = 'new';
  visit(start(state), 0, 27);
  state.offline = false;
  state.onRequest = call => call.share === 'old' ? { accepted: 60, ignored: 40 } : undefined;
  await start(state).flush();
  assert.deepEqual(state.calls.map(x => [x.share, x.visitorId, x.events.length]), [
    ['old', 'visitor-b', 100], ['old', 'visitor-b', 15], ['new', 'visitor-a', 27]
  ]);
  state.onRequest = null;
  await start(state).flush();
  assert.deepEqual(state.calls[3], state.calls[1]);
  assert.equal(state.calls.length, 4);
});

test('读写受阻不覆盖未知内容，主键更新和清尾段之间退出也不拼接旧尾段', async () => {
  const state = client();
  visit(start(state), 0, 42);
  const b = start(state);
  state.unreadable = tail;
  visit(b, 42, 45);
  assert.equal(state.store.get(tail).items.length, 12);
  state.unreadable = null;
  state.stuck = tail;
  visit(b, 45, 46);
  assert.ok(state.store.has(tail));
  state.stuck = null;
  state.unwritable = tail;
  visit(start(state), 46, 48);
  state.unwritable = null;
  state.offline = false;
  await start(state).flush();
  assert.deepEqual(state.calls.flatMap(x => x.events).map(x => x.unitId),
    Array.from({ length: 48 }, (_, i) => 'device-' + i));
});

test('失败后自动上报退避，主动重试不等定时器，发出时又追加的记录不丢失', async () => {
  const state = client();
  const app = start(state);
  visit(app, 0, 31);
  state.offline = false;
  state.onRequest = () => { throw Error('统计暂不可用'); };
  await app.flush();
  visit(app, 31, 40);
  assert.equal(state.calls.length, 1);
  state.now += 15001;
  let release;
  state.onRequest = () => new Promise(res => { release = res; });
  visit(app, 40, 41);
  assert.equal(state.calls.length, 2);
  visit(app, 41, 42);
  const task = app.flush();
  state.onRequest = null;
  release({ accepted: 41, ignored: 0 });
  await task;
  assert.equal(state.calls.length, 3);
  assert.deepEqual(state.calls[1].events.slice(0, 31), state.calls[0].events);
  assert.equal(state.calls[2].events[0].unitId, 'device-41');
  assert.equal(state.store.has(key), false);
  assert.equal(state.store.has(tail), false);
});

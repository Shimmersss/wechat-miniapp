// 仅记录微信给出的连通状态和断网次数。无请求队列，不缓存表单或报价。
const events = require('./events');
let disconnected = false;
let generation = 0;
let started = false;
let probe;

function update(next) {
  if (disconnected === next) return;
  disconnected = next;
  if (next) generation++;
  events.emit('network:changed', next);
}

function interpret(result) {
  if (typeof result?.isConnected === 'boolean') return !result.isConnected;
  const type = result?.networkType;
  if (type === 'none') return true;
  if (type && type !== 'unknown') return false;
}

// 回调可能晚于状态通知，也可能缺失。不会让一次微信查询卡住请求错误处理。
function check() {
  if (probe) return probe.promise;
  if (typeof wx.getNetworkType !== 'function') return Promise.resolve(undefined);
  const state = {};
  state.promise = new Promise(resolve => {
    state.finish = result => {
      if (probe !== state) return;
      probe = null;
      clearTimeout(state.timer);
      const next = interpret(result);
      if (next !== undefined) update(next);
      resolve(next);
    };
  });
  probe = state;
  state.timer = setTimeout(() => state.finish(), 1200);
  try { wx.getNetworkType({ success: state.finish, fail: () => state.finish() }); }
  catch (_) { state.finish(); }
  return state.promise;
}

function start() {
  if (!started) {
    started = true;
    try {
      wx.onNetworkStatusChange?.(result => {
        const next = interpret(result);
        if (next === undefined) return;
        if (probe) probe.finish(result);
        else update(next);
      });
    } catch (_) { /* 不支持监听的宿主仍可在回到前台和请求失败时检查。 */ }
  }
  return check();
}

// 断网前发出的旧请求晚到不能解除提示。断网后主动重试确实收到了服务端响应时可恢复。
function received(epoch) {
  if (disconnected && epoch === generation) {
    if (probe) probe.finish({ isConnected:true });
    else update(false);
  }
}

async function retry() {
  await check();
  if (disconnected) wx.showToast({title:'暂未联网，请检查网络设置',icon:'none'});
}
const offline = () => disconnected;
const epoch = () => generation;
const changed = before => disconnected || generation !== before;
const listen = fn => events.on('network:changed', fn);

module.exports = { start, check, retry, received, offline, epoch, changed, listen };

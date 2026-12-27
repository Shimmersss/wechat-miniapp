const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');

function device(t) {
  const queue = [], toasts = [], modals = [], events = [];
  let listener;
  global.wx = {
    getNetworkType:input=>queue.push(input),
    onNetworkStatusChange:fn=>{ assert.ok(!listener);listener=fn; },
    showModal:modal=>modals.push(modal),
    showToast:o=>toasts.push(o.title),
    getStorageSync() {}
  };
  t.after(()=>{ delete global.wx; });
  for (const name of ['events','network','confirm','request']) delete require.cache[require.resolve('../../miniprogram/utils/'+name)];
  const network = require('../../miniprogram/utils/network');
  network.listen(value=>events.push(value));
  return { network,queue,toasts,modals,events,emit:result=>listener(result) };
}

test('联网探测合并并发调用，较新的微信事件优先。重复事件与上一次断网前的响应不产生误刷新', async t=>{
  const { network:n,queue,events,emit } = device(t);
  const start=n.start();
  assert.equal(start,n.start());
  assert.equal(start,n.check());
  assert.equal(queue.length,1);
  const before=n.epoch();
  emit({isConnected:false,networkType:'unknown'});
  assert.equal(await start,true);
  const first=n.epoch();
  assert.ok(n.changed(before));
  queue[0].success({networkType:'wifi'});
  emit({networkType:'none'});
  emit({networkType:'unknown'});
  n.received(before);
  assert.deepEqual(events,[true]);
  assert.ok(n.offline());
  const checking=n.check();
  const notify=queue.at(-1);
  emit({isConnected:true});
  assert.equal(await checking,false);
  notify.success({networkType:'none'});
  assert.ok(!n.offline());
  emit({networkType:'wifi'});
  emit({networkType:'none'});
  n.received(first);
  assert.ok(n.offline());
  n.received(n.epoch());
  assert.ok(!n.offline());
  assert.deepEqual(events,[true,false,true,false]);
});

test('网络查询抛错、宿主未回调或无监听能力时可退出，超时回调不会改变当前状态',async t=>{
  const { network:n,queue,events }=device(t);
  wx.onNetworkStatusChange=()=>{ throw Error('unavailable'); };
  assert.equal(await n.start(),undefined);
  queue[0].success({networkType:'none'});
  assert.deepEqual(events,[]);
  wx.getNetworkType=()=>{ throw Error('interrupted'); };
  assert.equal(await n.check(),undefined);
  delete wx.getNetworkType;
  assert.equal(await n.check(),undefined);
});

test('敏感确认跨断网失效，本机挂单仍能确认，恢复后重新打开才可继续，不复用旧原因',async t=>{
  const { network:n,modals,toasts,emit }=device(t);
  const {confirmSensitive}=require('../../miniprogram/utils/confirm');
  const initial=n.start();
  emit({networkType:'wifi'});
  await initial;
  const request=()=>confirmSensitive({title:'确认退款',needReason:true});
  const first=request();
  emit({networkType:'none'});
  assert.equal((await request()).confirmed,false);
  const local=confirmSensitive({title:'本机暂存'});
  assert.equal(modals.length,2);
  modals.pop().success({confirm:true});
  assert.equal((await local).confirmed,true);
  emit({isConnected:true});
  modals.shift().success({confirm:true});
  assert.deepEqual(await first,{confirmed:false,reason:''});
  assert.equal(toasts.length,2);
  const next=request();
  modals.shift().success({confirm:true});
  assert.deepEqual(await next,{confirmed:true,reason:'确认退款'});
});

test('请求失败保留网络提示，原始 URL、串码和签名不写入前端日志',async t=>{
  const { network:n,emit }=device(t);
  const pending=n.start();
  emit({isConnected:true});
  await pending;
  const name=require.resolve('../../miniprogram/config/index');
  require.cache[name]={loaded:true,exports:{backend:'vps',gatewayBaseUrl:'https://store.example',storageKeys:{}}};
  const { transportError }=require('../../miniprogram/utils/request');
  const marker=randomUUID();
  const log=t.mock.method(console,'warn',()=>{});
  const failure=transportError({errMsg:'timeout https://store.example/units?imei='+marker+'&signature='+marker});
  emit({networkType:'none'});
  assert.match((await failure).message,/没有网络/);
  assert.ok(!JSON.stringify(log.mock.calls.map(call=>call.arguments)).includes(marker));
});

// 挂单仅在当前小程序进程、当前授权身份内保留。顾客资料、凭证、原始串码和付款方式不进入挂单。
const {accessKey}=require('../../../utils/permission');
const events=require('../../../utils/events');
const {storeTime}=require('../../../utils/format');
let scope='',serial=0;
const rows=new Map();
function bind(user) {
  const next=accessKey(user);
  if (scope!==next) rows.clear();
  scope=next;
}
events.on('auth:changed',bind);
function summaries(user) {
  bind(user);
  return Array.from(rows.values(),r=>r.summary).reverse();
}
function save(user,cart,total) {
  bind(user);
  if (!scope || !cart.length) return;
  const id=String(++serial);
  const summary={id,time:storeTime(Date.now()),name:cart[0].name,count:cart.length,total};
  rows.set(id,{summary,cart:cart.map(u=>({...u}))});
}
function take(user,id) {
  bind(user);
  const row=rows.get(id);
  rows.delete(id);
  return row?.cart;
}
module.exports={save,summaries,take};

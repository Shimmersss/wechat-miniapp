const {code}=require('../sales/dossier');

// 只提取可售卡片字段。意向单查询还会返回设备档案，不能整份放进收银台或挂单。
function line(unit,old={}) {
  const {id,name,ram,storage,color,serialMasked,imeiMasked,priceVersion,retail,wholesale}=unit;
  const channel=old.channel==='wholesale' && wholesale==null?'retail':old.channel||'retail';
  const stale=old.priceVersion!==undefined && (old.priceVersion!==priceVersion || old.channel!==channel);
  return {id,name,spec:[ram,storage,color].filter(Boolean).join(' · '),serialMasked:serialMasked||'',
    imeiMasked:imeiMasked||'',identifierMode:imeiMasked?'imei':'serial',tail:id.slice(-6).toUpperCase(),
    retail,priceVersion,channel,...(wholesale!=null?{wholesale}:{}),
    // 上次的金额只来自同一身份、同一设备和渠道的服务端核价，仅作本次比较，不进下单请求。
    previousPrice:stale && old.channel===channel && Number.isFinite(old.quoted)?old.quoted:null,
    price:stale?'':old.price||'',stale};
}

// 不可售的意向主机仍须保留，不能用别的库存代替原意向成交。
function availability(cart,required,focus=false) {
  const blocked=cart.filter(u=>u.unavailable);
  const removable=blocked.filter(u=>u.id!==required);
  return {blockedCount:blocked.length,removableCount:removable.length,onlyBlocked:focus && blocked.length>0};
}

function revalidate(original,fresh) {
  const units=new Map(fresh.map(unit=>[unit.id,unit]));
  const cart=original.map(old=>units.has(old.id)?line(units.get(old.id),old):{...old,unavailable:true});
  const stale=cart.filter(unit=>unit.stale).length;
  const reset=cart.filter((unit,i)=>unit.stale && original[i].price!=='').length;
  const blocked=cart.filter(unit=>unit.unavailable).length;
  return {cart,stale,reset,warning:[
    blocked?blocked+' 台已不可售，请移除标记设备或回原意向核实。':'',
    stale?stale+' 台报价已更新。':'',
    reset?'其中 '+reset+' 台已清除原改价，请重新核对。':''
  ].join('')};
}

// 比较用的两次合计都取自服务端。选机、顺序或报价渠道变过就不再对照原合计。
function previousTotal(last,cart) {
  if (!Array.isArray(last?.items) || last.items.length!==cart.length || !Number.isFinite(last.total)) return null;
  return last.items.every((item,i)=>item.id===cart[i].id && item.channel===cart[i].channel)
    ?last.total:null;
}

// 切换渠道时同步作废原渠道金额，避免新核价失败后用旧零售价对照同行价。
function editLine(unit,channel,price='') {
  return {...unit,price,channel,stale:false,previousPrice:null,
    ...(channel===unit.channel?{}:{quoted:null,base:null,changed:false,repriced:false})};
}

function codesFrom(raw) {
  const codes=String(raw||'').split(/[\r\n,，;；\t]+/).map(v=>v.trim()).filter(Boolean).map(code);
  if (!codes.length) throw new Error('请输入设备编号、IMEI 或序列号');
  if (codes.length>100) throw new Error('每次最多识别 100 个编号');
  const wrong=codes.findIndex(v=>!v || v.length>40);
  if (wrong!==-1) throw new Error('第 '+(wrong+1)+' 个编号格式有误，请检查分行');
  return codes;
}

const problems={missing:'未找到',ambiguous:'对应多台，请从库存选择',unavailable:'当前不可售',
  duplicate:'本次输入重复',existing:'已在单内',full:'超出单笔 100 台'};
function merge(cart,rows) {
  const existing=new Set(cart.map(item=>item.id));
  const seen=new Set();
  const added=[],rejected=[];
  for (const {unit,position,state} of rows) {
    let reason=state;
    if (unit && state==='matched') {
      if (existing.has(unit.id)) reason='existing';
      else if (seen.has(unit.id)) reason='duplicate';
      else if (cart.length+added.length>=100) reason='full';
      else { added.push(line(unit)); seen.add(unit.id); continue; }
    }
    rejected.push({position,label:problems[reason]||'未识别'});
  }
  return {cart:cart.concat(added),added:added.length,rejected};
}
function intent(data) {
  const {cart,payIndex,payMethods,customer,phone,remark,customerRequestId,receipts}=data;
  return {
    payMethod:payMethods[payIndex],customer:customer.trim(),phone:phone.trim(),remark:remark.trim(),
    items:cart.map(u=>({unitId:u.id,priceVersion:u.priceVersion,channel:u.channel,
      ...(u.price!==''?{price:u.price}:{})})),
    ...(customerRequestId?{customerRequestId}:{}),
    ...(receipts.length?{receipts:receipts.map(f=>({fileId:f.fileId}))}:{})
  };
}

// 每台设备只含 line() 取出的扁平字段。追加与改价只更新发生变化的路径。
// 删除整行、顺序变化或重新授权后字段消失时必须整体覆盖，不能留下旧批发价和旧状态。
function cartPatch(before,cart) {
  if (before===cart) return {};
  if (!before.length || cart.length<before.length) return {cart};
  const patch={};
  cart.forEach((unit,i)=>{
    const old=before[i];
    if (old===unit) return;
    const path='cart['+i+']';
    if (!old || old.id!==unit.id || Object.keys(old).some(key=>unit[key]===undefined)) {
      patch[path]=unit;
      return;
    }
    for (const key of Object.keys(unit)) {
      if (old[key]!==unit[key]) patch[path+'.'+key]=unit[key];
    }
  });
  return patch;
}

// 报价逐行核对编号与版本，一行缺失也不展示混合新旧价格的合计。
function applyReview(cart,review) {
  if (!review?.reviewVersion || !Number.isFinite(review.total) || review.items?.length!==cart.length ||
      cart.some((u,i)=>u.id!==review.items[i]?.unitId || u.channel!==review.items[i].channel ||
        u.priceVersion!==review.items[i].priceVersion || !Number.isFinite(review.items[i].price))) {
    throw new Error('报价单与所选设备不符，请重新核对');
  }
  const {items,...quote}=review;
  const lines=cart.map((u,i)=>{
    const {price,basePrice,changed}=items[i];
    const repriced=u.stale && Number.isFinite(u.previousPrice) && u.previousPrice!==price;
    if (u.quoted===price && u.base===basePrice && u.changed===changed && u.repriced===repriced) return u;
    return {...u,quoted:price,base:basePrice,changed,repriced};
  });
  quote.repriced=lines.filter(u=>u.repriced).length;
  quote.canSwitch=lines.some(u=>u.channel!=='agent' && u.wholesale!=null);
  return {cart:lines,quote,total:quote.total};
}
function reviewPatch(before,cart,review) {
  const {cart:checked,quote,total}=applyReview(cart,review);
  // 视图只接收展示值。开单仍须重新核价，确认后只提交当次服务端返回的 reviewVersion。
  const {changeCount,repriced,canSwitch,baseTotal,discount,surcharge}=quote;
  return {...cartPatch(before,checked),total,
    quote:{changeCount,repriced,canSwitch,...(changeCount?{baseTotal,discount,surcharge}:{})}};
}

module.exports={line,revalidate,availability,previousTotal,editLine,codesFrom,merge,intent,cartPatch,applyReview,reviewPatch};

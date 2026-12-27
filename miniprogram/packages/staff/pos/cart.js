const {code}=require('../sales/dossier');

// 只提取可售卡片字段。意向单查询还会返回设备档案，不能整份放进收银台或挂单。
function line(unit,old={}) {
  const {id,name,ram,storage,color,serialMasked,imeiMasked,priceVersion,retail,wholesale}=unit;
  const channel=old.channel==='wholesale' && wholesale==null?'retail':old.channel||'retail';
  const stale=old.priceVersion!==undefined && (old.priceVersion!==priceVersion || old.channel!==channel);
  return {id,name,spec:[ram,storage,color].filter(Boolean).join(' · '),serialMasked:serialMasked||'',
    imeiMasked:imeiMasked||'',identifierMode:imeiMasked?'imei':'serial',tail:id.slice(-6).toUpperCase(),
    retail,priceVersion,channel,...(wholesale!=null?{wholesale}:{}),
    price:stale?'':old.price||'',stale};
}

function revalidate(original,fresh) {
  const units=new Map(fresh.map(unit=>[unit.id,unit]));
  const cart=original.map(old=>units.has(old.id)?line(units.get(old.id),old):{...old,unavailable:true});
  const stale=cart.filter(unit=>unit.stale).length;
  const reset=cart.filter((unit,i)=>unit.stale && original[i].price!=='').length;
  const blocked=cart.filter(unit=>unit.unavailable).length;
  return {cart,warning:[
    blocked?blocked+' 台已不可售，请移除标记设备或回原意向核实。':'',
    stale?stale+' 台报价已更新。':'',
    reset?'其中 '+reset+' 台已清除原改价，请重新核对。':''
  ].join('')};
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
    return {...u,quoted:price,base:basePrice,changed};
  });
  quote.canSwitch=lines.some(u=>u.channel!=='agent' && u.wholesale!=null);
  return {cart:lines,quote,total:quote.total};
}
module.exports={line,revalidate,codesFrom,merge,intent,applyReview};

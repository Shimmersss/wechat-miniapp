const { equal,order,resolver }=require('../config-merge');
const { DEFAULT_SHOP_SORT,RULE_META,BRAND_LIMIT,PIN_LIMIT }=require('./config');
const { UNIT_STATUS }=require('../../../constants/status');
const { storeTime }=require('../../../utils/format');

const presets=[
  {key:'latest',text:'上新优先',sort:['pinned','newest']},
  {key:'heat',text:'人气优先',sort:['pinned','views','newest']},
  {key:'price',text:'低价优先',sort:['pinned','price','newest']},
  {key:'age',text:'长库龄优先',sort:['pinned','newest']}
];
function preset(key) {
  const active=presets.find(row=>row.key===key)?.sort;
  if (!active) return;
  const all=DEFAULT_SHOP_SORT.rules;
  const keys=active.concat(all.map(row=>row.key).filter(k=>!active.includes(k)));
  return keys.map(k=>{
    const rule={...all.find(r=>r.key===k),enabled:active.includes(k)};
    if (key==='age' && k==='newest') rule.dir='asc';
    return rule;
  });
}
const positions=list=>list.map((_,index)=>'第 '+(index+1)+' 位');
const title=(row,days)=>{
  const def=RULE_META[row.key];
  if (row.key==='views') return '近 '+days+' 天热度';
  return def.dirs?.find(d=>d.value===row.dir)?.label || def.label;
};
function move(rows,from,to) {
  if (from===to || !rows[from] || !rows[to]) return rows;
  const next=rows.slice();
  const [item]=next.splice(from,1);
  next.splice(to,0,item);
  return next;
}
const labelPin=pin=>pin?[pin.name,pin.storage,pin.color,pin.imeiMasked || pin.serialMasked].filter(Boolean).join(' ') || '已不可用':'待核对';
const labelBrand=(store,value)=>store.find(b=>b.value===value)?.label || value;

function merge(base,local,remote,choices,meta) {
  const conflicts=[],decide=resolver(conflicts,choices);
  const {brands,devices}=meta;
  const [b,l,r]=[base.config,local.config,remote.config];
  const keys=list=>list.rules.map(i=>i.key);
  const find=(config,key)=>config.rules.find(v=>v.key===key);
  const all=new Set(keys(b));
  const rank=order(keys(b),keys(l),keys(r),all,decide,'rules','优先级',key=>RULE_META[key].label);
  const rules=rank.map(key=>decide('rule_'+key,RULE_META[key].label,find(b,key),find(l,key),find(r,key),
    item=>item.enabled?title(item,l.viewDays)+' · 已开启':'关闭'));
  const viewDays=decide('days','浏览热度周期',b.viewDays,l.viewDays,r.viewDays,n=>n+' 天');
  // 每一整列决定展示先后。两方都编排同一列时不可擅自混排或截断。
  const brandOrder=decide('brands','品牌顺序',b.brandOrder,l.brandOrder,r.brandOrder,
    list=>list.map(k=>labelBrand(brands,k)).join('、') || '未指定品牌');
  const unitIds=decide('pins','置顶顺序',base.unitIds,local.unitIds,remote.unitIds,
    ids=>ids.map(id=>labelPin(devices.get(id))+'（'+id.slice(-4)+'）').join('、') || '不置顶');
  return {draft:{config:{rules,brandOrder,viewDays},unitIds},conflicts,unresolved:conflicts.filter(c=>!c.choice).length};
}

function pinRows(unitIds,devices) {
  const lots=new Set();
  return unitIds.map(unitId=>{
    const row=devices.get(unitId);
    if (!row) return {unitId,name:'正在读取设备',loading:true};
    const {lotId,status,customer,peer}=row;
    const live=customer || peer;
    const overlap=lotId && live && lots.has(lotId);
    if (lotId && live) lots.add(lotId);
    return {...row,name:row.name || '设备不存在',spec:[row.storage,row.color].filter(Boolean).join(' · '),
      note:overlap?'同批合并':lotId?'按批展示':'',
      show:customer && peer?'双渠道':customer?'仅顾客':peer?'仅同行':status==='in_stock'?'未开放':UNIT_STATUS[status]?.label || '不可用',
      live,overlap:!!overlap};
  });
}
function summarize({config,unitIds},devices,brands) {
  const {rules,viewDays,brandOrder}=config;
  const enabled=rules.filter(r=>r.enabled);
  const pins=pinRows(unitIds,devices);
  const labels=brandOrder.map(value=>({value,label:labelBrand(brands,value)}));
  const effect=enabled.map(r=>title(r,viewDays));
  const selected=presets.find(p=>equal(enabled,preset(p.key).filter(r=>r.enabled)));
  const pinAt=enabled.findIndex(rule=>rule.key==='pinned');
  const brandAt=enabled.findIndex(rule=>rule.key==='brand');
  const inactive=pins.filter(r=>!r.loading && !r.live).length;
  const fields=rules.map((rule,index)=>{
    const meta=RULE_META[rule.key];
    const shadowed=rule.enabled && rules.slice(0,index).some(v=>v.enabled && v.key==='newest');
    const empty=rule.enabled && (rule.key==='pinned' && !pins.length || rule.key==='brand' && !labels.length);
    return {...rule,label:meta.label,dirs:meta.dirs || [],hint:meta.hint || '',shadowed,empty};
  });
  const note=[];
  if (!enabled.length) note.push('未开启规则，默认按新上架在前');
  if (pinAt<0 && pins.length) note.push('置顶规则已关闭');
  if (pinAt>0 && pins.length) note.push('置顶只在前序条件相同时生效');
  if (inactive) note.push(inactive+' 台当前不展示');
  if (brandAt<0 && labels.length) note.push('品牌顺序未启用');
  if (pins.some(row=>row.overlap)) note.push('同批可见设备合并展示');
  if (fields.some(r=>r.shadowed)) note.push('上架时间之后的规则仅在同一时刻入库时生效');
  return {
    fields,pins,pinAt,brandAt,inactive,viewDays,labels,presetKey:selected?.key || '',enabled:enabled.length,
    ruleRange:positions(fields),brandRange:positions(labels),pinRange:positions(pins),
    effect:effect.length?effect:['新上架在前'],hints:note
  };
}

function validate(state) {
  if (state.unitIds.length>PIN_LIMIT || state.config.brandOrder.length>BRAND_LIMIT) throw Error('编排条目过多，请先移除部分内容');
  return {config:state.config,unitIds:state.unitIds};
}
function compare(group) {
  const {before,after,channel,total}=group;
  const cards=(list,other,old)=>list.map((row,i)=>{
    const at=other.findIndex(item=>item.id===row.id);
    const delta=old?i-at:at-i;
    const state=at<0?(old?'exit':'enter'):!delta?'same':delta>0?'rise':'fall';
    const mark=at<0?(old?'移出前十':'新进前十'):delta?(old?'将排第 ':'原第 ')+(at+1):'不变';
    const spec=[row.storage,row.color,row.grade].filter(Boolean).join(' · ');
    return {...row,rank:i+1,spec,state,mark};
  });
  const next=cards(after,before,false),prev=cards(before,after,true);
  const changed=next.filter(r=>r.state!=='same').length,added=next.filter(r=>r.state==='enter').length;
  return {channel,total,changed,added,next,prev,label:channel==='peer'?'同行':'顾客',
    summary:!changed?'前十名次不变':changed+' 个位置有变化'+(added?'，新进 '+added+' 台':'')};
}
function review(result,state,base,meta) {
  const groups=result.channels.map(compare);
  const same=equal(state,base);
  const modifications=[];
  if (!equal(state.config.rules,base.config.rules)) modifications.push('优先规则');
  if (!equal(state.unitIds,base.unitIds)) modifications.push('置顶设备');
  if (!equal(state.config.brandOrder,base.config.brandOrder)) modifications.push('品牌顺序');
  if (state.config.viewDays!==base.config.viewDays) modifications.push('热度周期');
  const changes=modifications.join('、');
  const notes=summarize(state,meta.devices,meta.brands).hints;
  return {same,groups,changes,notes,time:storeTime(result.now),
    prompt:[changes+'将同时生效',...groups.map(g=>g.label+'端'+g.summary),...notes].join('。')};
}

module.exports={presets,preset,move,merge,summarize,validate,review,labelBrand};

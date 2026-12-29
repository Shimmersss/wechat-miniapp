const { equal,resolver,order } = require('../config-merge');
const LIMITS = { blocks:10,title:20,body:300,caption:30,keyword:40 };
const TONES = [
  { value:'plain',label:'暖纸',note:'信封' },
  { value:'accent',label:'石青',note:'手机' },
  { value:'ink',label:'雾蓝',note:'手表' }
];
const STATES={
  visible:{label:'展示中',tone:'green'},planned:{label:'待展示',tone:'blue'},
  missing:{label:'缺图',tone:'red'},ended:{label:'已结束',tone:'quiet'},hidden:{label:'已停用',tone:'quiet'}
};
const key=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,8);
const newText=()=>({id:key(),type:'text',enabled:true,position:'top',title:'',body:'',tone:'accent'});
const newImage=file=>({id:key(),type:'image',enabled:true,position:'top',fileId:file.fileId,caption:'',imageUrl:file.url || '',fit:'contain'});
function raw(state) {
  return {blocks:state.blocks.map(({imageUrl,...data})=>data)};
}
function payload(state) {
  const {blocks}=raw(state);
  if (blocks.length>LIMITS.blocks) throw Error('最多展示 10 张海报，请先移除多余海报');
  return { config:{blocks:blocks.map((b,i)=>{
    const title='第 '+(i+1)+' 张';
    for (const k of ['keyword','body','title','caption']) if (typeof b[k]==='string') b[k]=b[k].trim();
    if (!b.keyword) delete b.keyword;
    if (!b.startAt) delete b.startAt;
    if (!b.endAt) delete b.endAt;
    if (b.startAt && b.endAt && b.endAt<=b.startAt) throw Error(title+'的结束时间应晚于开始时间');
    if (b.type==='text' && !b.body) throw Error(title+'还没有填写正文');
    if (b.type==='image' && !b.fileId) throw Error(title+'需要一张图片');
    return b;
  })} };
}
const title=item=>item ? item.title || item.caption || item.body?.trim().slice(0,18) || (item.type==='image'?'图片海报':'文字海报') : '已移除';
function description(item) {
  if (!item) return '已移除';
  return [title(item),item.enabled?'启用':'停用',item.body && item.title?item.body:'',item.type==='image'?'图片尾号 '+item.fileId.slice(-6):'',
    TONES.find(t=>t.value===item.tone)?.label,item.keyword,item.startAt?.replace('T',' '),item.endAt?.replace('T',' ')].filter(Boolean).join(' · ');
}
// 一张海报内部的图文、排期和关联搜索一同核对，避免把文案和另一人的链接拼在一起。
function merge(base,local,remote,choices) {
  const conflicts=[],entries=new Map(),decide=resolver(conflicts,choices);
  const [before,left,right]=[base,local,remote].map(v=>new Map(raw(v).blocks.map(b=>[b.id,b])));
  const photos=new Map(local.blocks.concat(remote.blocks).filter(x=>x.imageUrl).map(x=>[x.fileId,x.imageUrl]));
  for (const id of new Set([...before.keys(),...left.keys(),...right.keys()])) {
    const picked=decide('poster_'+id,title(before.get(id) || left.get(id) || right.get(id)),
      before.get(id),left.get(id),right.get(id),description);
    if (!picked) continue;
    entries.set(id,picked.type==='image'?{...picked,imageUrl:photos.get(picked.fileId) || ''}:picked);
  }
  const ids=order([...before.keys()],[...left.keys()],[...right.keys()],entries,decide,'order','海报顺序',id=>title(entries.get(id)));
  return {draft:{blocks:ids.map(id=>entries.get(id))},conflicts,unresolved:conflicts.filter(c=>!c.choice).length};
}
function changes(base,next) {
  const prev=raw(base).blocks,now=raw(next).blocks;
  const byId=new Map(prev.map(b=>[b.id,b]));
  const updated=now.filter(b=>byId.has(b.id) && !equal(b,byId.get(b.id))).length;
  const shared=now.filter(b=>byId.has(b.id)).map(b=>b.id);
  const moved=!equal(shared,prev.filter(b=>shared.includes(b.id)).map(b=>b.id));
  return [now.length>shared.length?'新增 '+(now.length-shared.length)+' 张':'',updated?'修改 '+updated+' 张':'',
    prev.length>shared.length?'移除 '+(prev.length-shared.length)+' 张':'',moved?'调整顺序':''].filter(Boolean).join(' · ');
}
module.exports={LIMITS,TONES,STATES,key,newText,newImage,raw,payload,merge,title,changes};

const { createPage } = require('../../../utils/page');
const { PERM } = require('../../../constants/roles');
const api = require('../../../api/index');
const media = require('../../../utils/media');
const { confirmSensitive } = require('../../../utils/confirm');
const { equal } = require('../config-merge');
const posters = require('../../../utils/home-poster');
const { initial,publishing,top } = require('../showcase/publish');
const { LIMITS,TONES,STATES,key,newText,newImage,raw,payload,merge,title,changes } = require('./config');

const editor=publishing({
  section:'home',title:'首页海报',read:api.inventory.shopHome,history:api.inventory.shopHomeHistory,
  revision:api.inventory.shopHomeVersion,preview:api.inventory.previewShopHome,write:api.inventory.saveShopHome
});
const fields=[{key:'startAt',label:'开始展示',empty:'发布后立即展示'},{key:'endAt',label:'结束展示',empty:'一直展示'}];
const parts=value=>({date:value.slice(0,10),time:value.slice(11,16)});
const human=value=>value?.replace('T',' ') || '';
const times=b=>fields.map(f=>({...f,set:!!b[f.key],...parts(b[f.key] || '')}));
function nextTime(block,instant) {
  const {startAt:start,endAt:end}=block;
  if (start && start>instant) return human(start)+' 开始';
  if (end) return human(end)+' 结束';
  return human(start)+' 起';
}
function view(b,instant,dirty) {
  const state=b.type==='image' && !b.imageUrl?'missing':posters.stateAt(b,instant);
  const badge=STATES[state];
  const label=state==='visible' && dirty?'发布后展示':badge.label;
  return {id:b.id,name:title(b),state,label,tone:badge.tone,image:b.type==='image',enabled:b.enabled,
    url:b.type==='image'?b.imageUrl || '':'/assets/home/'+b.tone+'.svg',scheduled:!!b.startAt || !!b.endAt,
    note:b.startAt || b.endAt?nextTime(b,instant):b.keyword?'关联搜索 · '+b.keyword:b.type==='image'?'图片海报':'文字海报'};
}
function recheck(active,blocks) {
  const visible=blocks.filter(block=>active.includes(block.id));
  return {homeBlocks:visible.map(posters.presentation),slide:0};
}
createPage({
  requireStaff:true,permission:PERM.SHARE,
  ...editor,...posters.methods,
  data:{
    ...initial(),limits:LIMITS,tones:TONES,editor:false,rows:[],positions:[],active:0,focus:null,meta:null,times:[],
    amount:0,enabled:0,homeBlocks:[],slide:0,readingBanner:null,imageError:'',testing:false,testDate:'',testTime:''
  },
  raw,payload,merge,
  toState(row) { return {blocks:row.config.blocks || []}; },
  serverExtras(row) { this.offset=Date.parse(row.now)-Date.now() || 0; },
  async revive(state,remote) {
    if (!Array.isArray(state.blocks)) throw Error('草稿无法读取');
    const images=state.blocks.filter(b=>b.type==='image').map(b=>({
      id:b.id,type:'image',fileId:b.fileId,enabled:false,position:'top',caption:''
    }));
    if (!images.length) return state;
    const out=await api.inventory.previewShopHome({version:remote.version,config:{blocks:images}});
    const urls=new Map(out.config.blocks.map(b=>[b.fileId,b.imageUrl]));
    return {blocks:state.blocks.map(b=>b.type==='image'?{...b,imageUrl:urls.get(b.fileId) || ''}:b)};
  },
  hasPanel() { return this.data.editor || this.data.readingBanner; },
  clock() { return Date.now()+(this.offset || 0); },
  resumeEditor() {
    this.useUpload();
    if (this.data.screen==='work') this.updateEditor(this.state,{});
  },
  updateEditor(state,options={}) {
    const {blocks}=state;
    const old=this.data.focus?.id;
    const found=blocks.findIndex(b=>b.id===old);
    const active=Math.max(0,Math.min(blocks.length-1,options.index??(options.reset?0:found<0?this.data.active:found)));
    const at=posters.minute(this.clock());
    const dirty=!equal(raw(state),raw(this.baseline));
    const rows=blocks.map(b=>view(b,at,dirty));
    const focus=blocks[active] ? posters.presentation(blocks[active]) : null;
    const edit=!!focus && !options.reset && (options.edit ?? this.data.editor);
    const meta=rows[active] || null;
    const patch={rows,focus,meta,active,times:focus?times(focus):[],homeBlocks:focus?[focus]:[],editor:edit};
    if (!options.key) Object.assign(patch,{imageError:'',amount:rows.filter(x=>x.state==='visible').length,
      enabled:rows.filter(x=>x.enabled).length,positions:rows.map((_,i)=>'第 '+(i+1)+' 位')});
    this.setData(patch);
  },
  onPick(e) {
    if (!this.editable()) return;
    const index=Number(e.currentTarget.dataset.index);
    this.closeInput();
    this.updateEditor(this.state,{index,edit:true});
    this.setData({notice:'',error:''});
    top();
  },
  onEdit() {
    if (this.editable()) { this.setData({editor:true}); top(); }
  },
  onList() {
    if (!this.editable()) return;
    this.closeInput();
    this.setData({editor:false});
    top();
  },
  onSelectPoster(e) {
    if (!this.editable()) return;
    this.closeInput();
    this.updateEditor(this.state,{index:Number(e.detail.value)});
  },
  add(block) {
    if (this.state.blocks.length>=LIMITS.blocks) return this.$toast('最多编排 10 张海报');
    const blocks=this.state.blocks.concat(block);
    if (this.change({blocks},{index:blocks.length-1,edit:true})) top();
  },
  onAddText() { if (this.editable()) this.add(newText()); },
  onAddImage() { return this.upload(false); },
  onReplaceImage() { return this.upload(true); },
  async upload(replace) {
    if (!this.editable() || !replace && this.state.blocks.length>=LIMITS.blocks) return;
    this.setData({uploading:true,error:''});
    try {
      const files=await media.pickAndUpload({count:1,scope:'public',purpose:'shop_home'});
      if (!files.length || this.disposed || !this.__authOk) return;
      const block=newImage(files[0]);
      this.uploaded={block,replace};
    } catch(err) {
      if (!this.disposed && this.__authOk && !String(err.errMsg || '').includes('cancel'))
        this.setData({error:err.message || '图片上传失败，请重试'});
    } finally {
      if (!this.disposed && this.__authOk) {
        this.setData({uploading:false});
        this.protected=null;
        this.protect();
        if (this.alive()) this.useUpload();
      }
    }
  },
  useUpload() {
    if (!this.editable() || !this.uploaded) return;
    const {replace,block}=this.uploaded;
    this.uploaded=null;
    if (replace) this.edit({fileId:block.fileId,imageUrl:block.imageUrl});
    else this.add(block);
  },
  onBannerError(e) {
    if (this.alive() && this.data.homeBlocks.some(b=>b.imageUrl===e.currentTarget.dataset.url))
      this.setData({imageError:'图片链接暂时不可用，点此刷新。'});
  },
  onRenew() {
    if (this.data.screen==='review') return this.onPreview();
    return this.guard(async rev=>{
      const state=await this.revive(this.state,{version:this.storedVersion});
      if (this.valid(rev)) this.present(state);
    });
  },
  edit(patch,index=this.data.active,inputKey='') {
    if (!this.editable() || !this.state.blocks[index]) return;
    const blocks=this.state.blocks.slice();
    blocks[index]={...blocks[index],...patch};
    this.change({blocks},{index,key:inputKey});
  },
  onText(e) {
    const field=e.currentTarget.dataset.key;
    if (!['keyword','title','caption','body'].includes(field)) return;
    const value=e.detail.value;
    this.edit({[field]:value},this.data.active,this.data.focus.id+'-'+field);
  },
  onStyle(e) {
    const {key,value}=e.currentTarget.dataset;
    if (key==='fit' || key==='tone') this.edit({[key]:value});
  },
  onEnable(e) {
    const at=e.currentTarget.dataset.index;
    this.edit({enabled:e.detail.value},at==null?this.data.active:Number(at));
  },
  onSchedule(e) {
    const field=e.currentTarget.dataset.key;
    const start=this.data.focus.startAt;
    const soon=field==='startAt';
    const time=soon?this.clock()+60000:Math.max(this.clock(),start?Date.parse(start+':00+08:00'):0)+86400000;
    this.edit({[field]:e.detail.value?posters.minute(time):''});
  },
  onTime(e) {
    const {key,part}=e.currentTarget.dataset;
    const value=parts(this.data.focus[key]);
    value[part]=e.detail.value;
    this.edit({[key]:value.date+'T'+value.time});
  },
  onMove(e) {
    const index=Number(e.currentTarget.dataset.index);
    const target=Number(e.detail.value);
    if (index===target || !this.editable()) return;
    const blocks=this.state.blocks.slice();
    const [item]=blocks.splice(index,1);
    blocks.splice(target,0,item);
    this.change({blocks},{index:target});
  },
  onDuplicate() {
    if (!this.editable()) return;
    const current=this.state.blocks[this.data.active];
    if (current) this.add({...current,id:key(),enabled:false});
  },
  onRemove() {
    const {active}=this.data;
    return this.guard(async rev=>{
      const {confirmed}=await confirmSensitive({title:'移除这张海报',content:'将从当前编排中移除，发布前可以撤销。',confirmText:'移除'});
      if (!confirmed || !this.valid(rev)) return;
      this.setData({busy:false});
      this.change({blocks:this.state.blocks.filter((_,i)=>i!==active)},{index:active,edit:false});
      top();
    });
  },
  previewState(result) {
    this.offset=new Date(result.now).getTime()-Date.now();
    this.previewBlocks=result.config.blocks;
    const now=posters.minute(this.clock());
    const rows=this.previewBlocks.map(b=>view(b,now,true));
    const count=result.active.length;
    const upcoming=rows.filter(r=>r.state==='planned').length;
    const summary=count?'现在展示 '+count+' 张海报':'当前无海报，首页按现货自动推荐';
    const info=changes(this.baseline,result.config);
    this.setData({...recheck(result.active,this.previewBlocks),testing:false,testDate:parts(now).date,testTime:parts(now).time,imageError:''});
    return {rows,now:human(now),active:result.active,summary,upcoming,info,
      prompt:[summary,upcoming?upcoming+' 张按排期展示':'',info].filter(Boolean).join('。')};
  },
  onSlide(e) { this.setData({slide:Number(e.detail.current)}); },
  onTestDate(e) {
    const next={[e.currentTarget.dataset.key]:e.detail.value};
    const at=(next.testDate || this.data.testDate)+'T'+(next.testTime || this.data.testTime);
    const active=this.previewBlocks.filter(b=>posters.stateAt(b,at)==='visible').map(b=>b.id);
    this.setData({...next,...recheck(active,this.previewBlocks),testing:true});
  },
  onNow() {
    const {active,now}=this.data.review;
    this.setData({...recheck(active,this.previewBlocks),testDate:now.slice(0,10),testTime:now.slice(11),testing:false});
  }
});

const { createPage } = require('../../../utils/page');
const { PERM, ROLE_LABELS } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { ranges, rangeText, today, offsetDay } = require('../../../utils/store-dates');
const api = require('../../../api/index');
const theme = require('../../../utils/theme');
const { cards, groups, short } = require('./entry');

const empty={ keyword:'',area:'',actorId:'',action:'',from:'',to:'',objectId:'',requestId:'' };
const choices={ actorId:'选择操作人',action:'选择操作' };
const firstActor={ id:'',label:'全部人员' };
const firstAction={ id:'',label:'全部操作' };
const label=(list,id)=>list.find(i=>i.id===id)?.label || short(id);
const initial=()=>({ rows:[],page:0,total:null,anchor:'',next:'',error:'' });
function tags(data) {
  const items=[],f=data.filters;
  if (f.objectId) items.push({key:'objectId',text:'对象 '+short(f.objectId)});
  if (f.requestId) items.push({key:'requestId',text:'同次操作 '+short(f.requestId)});
  if (f.actorId) items.push({key:'actorId',text:label(data.actors,f.actorId)});
  if (f.action) items.push({key:'action',text:label(data.actions,f.action)});
  if (f.from || f.to) items.push({key:'dates',text:rangeText(f,data.ranges)});
  return items;
}
function pick(data,draft) {
  return { draft, actorText:label(data.actors,draft.actorId),actionText:label(data.actions,draft.action),
    range:data.ranges.find(r=>r.from===draft.from && r.to===draft.to)?.id || '' };
}
createPage({
  requireStaff:true,permission:PERM.AUDIT_VIEW,
  data:{
    ...initial(), filters:{...empty},draft:null,tags:[],groups,loading:true,dark:false,ranges:ranges(),
    today:today(),actions:[firstAction],actors:[firstActor],filterError:'',filterLoading:false,
    selector:'',choiceTitle:'',choiceList:[],term:'',draftError:''
  },
  onLoad(query={}) {
    this.rev=this.optionsRev=0;
    const filters={...empty};
    for (const key of ['objectId','requestId','actorId']) if (query[key]) filters[key]=query[key];
    this.setData({filters});
    this.first=true;
  },
  onShow() {
    this.setData({dark:theme.get()==='dark'});
    if (this.first || this.interrupted || this.data.today!==today()) {
      this.first=this.interrupted=false;
      return this.refresh();
    }
  },
  onHide() {
    this.interrupted=!!this.data.loading || !!this.data.filterLoading;
    this.invalidate();
    this.optionsRev++;
    this.setData({draft:null,selector:'',loading:false,filterLoading:false});
  },
  onUnload() { this.invalidate(); this.optionsRev++; },
  active() { return this.__visible && this.__authOk; },
  invalidate() { clearTimeout(this.timer); return ++this.rev; },
  onPullDownRefresh() {
    if (this.data.draft) return wx.stopPullDownRefresh();
    return this.refresh().finally(()=>wx.stopPullDownRefresh());
  },
  onReachBottom() {
    if (this.data.next && !this.data.loading && !this.data.error && !this.data.draft) return this.load(false);
  },
  refresh() { return Promise.all([this.loadOptions(),this.load(true)]); },
  async loadOptions() {
    const rev=++this.optionsRev;
    this.setData({filterLoading:true,filterError:''});
    try {
      const options=await api.audit.filters();
      if (!this.active() || rev!==this.optionsRev) return;
      const actors=[firstActor,...options.actors.map(a=>({
        id:a.id,label:a.name,sub:[ROLE_LABELS[a.role],a.id.slice(-6).toUpperCase(),a.status==='disabled'?'停用':''].filter(Boolean).join(' · ')
      }))];
      const actions=[firstAction,...options.actions.map(id=>({id,label:options.titles?.[id] || id}))];
      const patch={actors,actions,today:options.today,ranges:ranges(options.today),filterLoading:false};
      const next={...this.data,...patch};
      this.setData({...patch,tags:tags(next),...(next.draft?pick(next,next.draft):{})});
      if (this.data.selector) this.searchOptions(this.data.term);
    } catch(err) {
      if (this.active() && rev===this.optionsRev) this.setData({filterLoading:false,filterError:err.message || '无法读取筛选项'});
    }
  },
  async load(reset) {
    const rev=this.invalidate();
    const {filters,rows,anchor,next}=this.data;
    const page=reset?1:this.data.page+1;
    const params={page,pageSize:24};
    for (const [k,v] of Object.entries(filters)) if (v.trim()) params[k]=v.trim();
    if (!reset) Object.assign(params,{anchor,cursor:next});
    this.setData({loading:true,error:'',tags:tags(this.data)});
    try {
      const result=await api.audit.journal(params);
      if (!this.active() || this.rev!==rev) return;
      const previous=reset?'':rows[rows.length-1]?.day;
      const day=this.data.today;
      const list=cards(result.list,this.data.user,previous,day,offsetDay(day,-1));
      const update=reset?{rows:list}:{};
      if (!reset) list.forEach((row,i)=>{ update['rows['+(rows.length+i)+']']=row; });
      this.setData({...update,total:result.total,anchor:result.anchor,next:result.next,page,loading:false});
    } catch(err) {
      if (this.active() && this.rev===rev) this.setData({loading:false,error:err.message || '暂时无法读取日志'});
    }
  },
  change(filters,delay=0) {
    if (!this.active()) return;
    this.invalidate();
    this.setData({...initial(),filters,draft:null,selector:'',loading:true,tags:tags({...this.data,filters})});
    wx.pageScrollTo({scrollTop:0,duration:0});
    if (delay) this.timer=setTimeout(()=>this.load(true),delay);
    else return this.load(true);
  },
  onRetry() { return this.load(!this.data.page); },
  onKeyword(e) { this.change({...this.data.filters,keyword:e.detail.value},280); },
  onSearch() { return this.change(this.data.filters); },
  onClearSearch() { return this.change({...this.data.filters,keyword:''}); },
  onGroup(e) {
    const area=e.currentTarget.dataset.key;
    if (this.data.filters.area!==area) return this.change({...this.data.filters,area});
  },
  onRemove(e) {
    const key=e.currentTarget.dataset.key;
    return this.change({...this.data.filters,...(key==='dates'?{from:'',to:''}:{[key]:''})});
  },
  onReset() { return this.change({...empty}); },
  onFilters() {
    if (!this.active()) return;
    this.setData({...pick(this.data,{...this.data.filters}),selector:'',draftError:''});
    if (this.data.filterError) return this.loadOptions();
  },
  onClose() {
    if (this.data.selector) this.setData({selector:'',term:'',choiceList:[]});
    else this.setData({draft:null});
  },
  onKeep() {},
  revise(patch) {
    if (!this.data.draft) return;
    this.setData({...pick(this.data,{...this.data.draft,...patch}),draftError:''});
  },
  onSelector(e) {
    const selector=e.currentTarget.dataset.key;
    this.setData({selector,choiceTitle:choices[selector]});
    this.searchOptions('');
  },
  onTerm(e) { this.searchOptions(e.detail.value); },
  searchOptions(term) {
    const list=this.data.selector==='actorId'?this.data.actors:this.data.actions;
    const keyword=term.trim().toLowerCase();
    this.setData({term,choiceList:list.filter(i=>[i.label,i.sub,i.id].join(' ').toLowerCase().includes(keyword))});
  },
  onSelect(e) {
    const key=this.data.selector;
    if (!key) return;
    this.revise({[key]:e.currentTarget.dataset.id});
    this.onClose();
  },
  onPreset(e) {
    const range=this.data.ranges.find(r=>r.id===e.currentTarget.dataset.key);
    if (range) this.revise({from:range.from,to:range.to});
  },
  onDate(e) { this.revise({[e.currentTarget.dataset.key]:e.detail.value}); },
  onRemoveScope(e) { this.revise({[e.currentTarget.dataset.key]:''}); },
  onClearDraft() { this.revise({...empty}); },
  onApply() {
    const {draft}=this.data;
    if (!draft) return;
    if (draft.from && draft.to && draft.from>draft.to) return this.setData({draftError:'起始日不能晚于结束日'});
    return this.change(draft);
  },
  onOpen(e) {
    const id=e.currentTarget.dataset.id;
    if (this.active() && !this.data.draft) this.$go(ROUTES.AUDIT_DETAIL,{id});
  }
});

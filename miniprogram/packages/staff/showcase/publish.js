const { base, operationPage } = require('../operation-page');
const { equal } = require('../config-merge');
const receipts = require('../../../utils/showcase-pending');
const { confirmSensitive } = require('../../../utils/confirm');
const { storeTime } = require('../../../utils/format');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const events = require('../../../utils/events');
const { ROUTES } = require('../../../utils/router');
const { save } = require('../../../utils/shop-snapshot');

const top = () => wx.pageScrollTo({scrollTop:0,duration:0});
const initial = () => ({
  ...base(), screen:'work',review:null,loading:true,ready:false,dirty:false,allowed:false,
  history:[],historyPage:0,historyMore:false,conflicts:[],unresolved:0,version:0,stamp:'',
  canUndo:false,canRedo:false,notice:'',stale:false,canAudit:false,draftTime:''
});

// 页面只提供各自的配置、校验、比较与预览展示。此处集中管理版本、撤销、草稿及发布回执。
function publishing({section,title,read,history,revision,preview,write}) {
  const pending=receipts[section];
  return {
    ...operationPage(pending),
    onLoad(query) {
      this.rev=0;
      this.resetSteps();
      const allowed=this.data.user?.role==='boss';
      this.setData({allowed,canAudit:can(this.data.user,PERM.AUDIT_VIEW),section,title,loading:false});
      if (allowed) this.attachEditor?.(query || {});
    },
    onShow() {
      if (!this.data.allowed) return;
      const hadPending=!!this.data.pending;
      this.resume();
      if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
      if (this.unwritten) { this.unwritten=null; return this.afterAbsent(); }
      if (!this.idle() || this.data.pending) return;
      if (!this.data.ready || hadPending) return this.refresh();
      this.resumeEditor?.();
    },
    onHide() {
      this.rev++;
      this.closeInput();
      this.onCloseBanner?.();
      this.setData({busy:false,loading:false});
      this.hideEditor?.();
    },
    onUnload() {
      this.rev++;
      this.disposed=true;
      this.detachEditor?.();
    },
    async onPullDownRefresh() {
      try {
        if (this.editable() && this.data.screen==='work' && !this.hasPanel?.()) await this.refresh(this.data.dirty);
      } finally { wx.stopPullDownRefresh(); }
    },
    onReachBottom() { if (this.data.screen==='history' && this.data.historyMore) return this.historyPage(false); },
    protect() {
      const active=this.data.dirty && !this.data.pending && !this.data.pendingIssue;
      if (this.disposed || this.protected===active) return;
      this.protected=active;
      if (active) wx.enableAlertBeforeUnload?.({ message:'本次改动还没有发布，可先存为本机草稿。' });
      else wx.disableAlertBeforeUnload?.();
    },
    valid(rev) { return this.alive() && rev===this.rev; },
    editable() { return this.data.allowed && this.idle() && !this.data.loading; },
    async guard(run) {
      if (!this.editable()) return;
      this.closeInput();
      const rev=++this.rev;
      this.setData({busy:true,error:''});
      try { await run(rev); }
      catch(error) {
        if (this.valid(rev)) this.onWriteError(error);
      } finally { if (this.valid(rev)) this.setData({busy:false}); }
    },
    refresh(rebase=false) {
      if (this.data.dirty && !rebase && this.data.ready) return this.refresh(true);
      return this.guard(async rev=>{
        if (!this.data.ready) this.setData({loading:true});
        const remote=await read();
        if (!this.valid(rev)) return;
        if (rebase && this.state && this.baseline) this.combine(remote,this.baseline,this.state);
        else this.adopt(remote);
      });
    },
    adopt(remote,next,notice='') {
      this.baseline=this.toState(remote);
      this.proposal=null;
      this.conflict=null;
      this.resetSteps();
      this.storedVersion=remote.version;
      this.serverExtras?.(remote);
      this.setData({
        version:remote.version,stamp:storeTime(remote.updatedAt),loading:false,ready:true,screen:'work',
        review:null,busy:false,notice,error:'',stale:false,conflicts:[],unresolved:0,draftTime:this.localTime()
      });
      this.present(next || this.baseline,{reset:true});
    },
    present(state,options) {
      this.state=state;
      const dirty=!equal(this.raw(state),this.raw(this.baseline));
      this.updateEditor(state,options || {});
      this.setData({dirty,canUndo:!!this.past.length,canRedo:!!this.future.length});
      this.protect();
    },
    resetSteps() { this.past=[]; this.future=[]; this.closeInput(); },
    closeInput() { this.inputKey=''; },
    change(next,options={}) {
      if (!this.editable() || this.data.screen!=='work' || equal(this.raw(this.state),this.raw(next))) return false;
      if (!options.key || options.key!==this.inputKey) {
        this.past.push(this.state);
        if (this.past.length>32) this.past.shift();
      }
      this.future=[];
      this.inputKey=options.key || '';
      this.setData({error:'',notice:''});
      this.present(next,options);
      return true;
    },
    step(from,to) {
      if (!this.editable() || this.data.screen!=='work' || !from.length) return;
      this.closeInput();
      to.push(this.state);
      this.setData({error:'',notice:''});
      this.present(from.pop(),{step:true});
    },
    onUndo() { this.step(this.past,this.future); },
    onRedo() { this.step(this.future,this.past); },
    draftKey() { return pending.keyFor(this.data.user)+'_draft'; },
    localTime() {
      try {
        const saved=wx.getStorageSync(this.draftKey());
        if (saved?.state && saved.base && saved.time) return storeTime(saved.time);
      } catch (_) {}
      return '';
    },
    onSaveDraft() {
      if (!this.editable() || !this.data.dirty) return;
      try {
        const key=this.draftKey();
        const draft={ time:Date.now(),base:this.raw(this.baseline),state:this.raw(this.state) };
        wx.setStorageSync(key,draft);
        if (!equal(wx.getStorageSync(key),draft)) throw Error();
        this.setData({ draftTime:storeTime(draft.time),notice:'草稿已存到这台设备，线上内容不变。' });
        this.$toast('草稿已保存','success');
      } catch (_) { this.$toast('草稿未保存，请检查本机存储空间'); }
    },
    onResumeDraft() {
      return this.guard(async rev=>{
        const draft=wx.getStorageSync(this.draftKey());
        if (!draft?.state || !draft.base) throw Error('本机草稿不可用');
        if (this.data.dirty && !(await confirmSensitive({title:'打开本机草稿',content:'将替换当前编辑内容。',confirmText:'打开'})).confirmed) return;
        if (!this.valid(rev)) return;
        const remote=await read();
        if (!this.valid(rev)) return;
        const next=await this.revive(draft.state,remote);
        if (this.valid(rev)) this.combine(remote,draft.base,next);
      });
    },
    onClearDraft() {
      return this.guard(async rev=>{
        const {confirmed}=await confirmSensitive({title:'删除本机草稿',content:'只删除这台设备上的草稿，当前编辑内容与线上版本不变。',confirmText:'删除'});
        if (confirmed && this.valid(rev)) {
          wx.removeStorageSync(this.draftKey());
          this.setData({draftTime:this.localTime(),notice:''});
        }
      });
    },
    onAudit() {
      if (this.data.canAudit && this.editable()) this.$go(ROUTES.AUDIT,{objectId:{home:'shop-home',sort:'shop-sort',label:'label-template'}[section]});
    },
    onHistory() {
      if (!this.editable()) return;
      this.setData({screen:'history',history:[],historyPage:0,historyMore:false});
      top();
      return this.historyPage(true);
    },
    onMore() { if (this.data.historyMore || this.data.error) return this.historyPage(!this.data.historyPage); },
    historyPage(reset) {
      return this.guard(async rev=>{
        const page=reset?1:this.data.historyPage+1;
        const response=await history({page,pageSize:10});
        if (!this.valid(rev)) return;
        const previous=reset?[]:this.data.history;
        const ids=new Set(previous.map(row=>row.version));
        const list=response.list.filter(row=>!ids.has(row.version)).map(row=>({...row,time:storeTime(row.publishedAt)}));
        this.setData({history:[...previous,...list],historyPage:page,historyMore:response.total>page*10});
      });
    },
    onRestore(e) {
      const version=Number(e.currentTarget.dataset.version);
      return this.guard(async rev=>{
        const {confirmed}=await confirmSensitive({title:'使用版本 '+version,content:'将内容放回编辑区，可以撤销。核对并发布后才会生效。',confirmText:'使用'});
        if (!confirmed || !this.valid(rev)) return;
        const saved=await revision(version);
        if (!this.valid(rev)) return;
        this.setData({screen:'work',busy:false});
        const changed=this.change(this.toState(saved),{reset:true});
        this.setData({notice:changed?'已载入版本 '+version+'，还没有发布。':'版本 '+version+' 与当前编排一致。'});
        top();
      });
    },
    combine(remote,baseState,local) {
      this.conflict={remote,baseState,local,choices:{}};
      const result=this.resolveChanges();
      if (!result.conflicts.length) this.adopt(remote,result.draft,
        equal(this.raw(result.draft),this.raw(this.toState(remote)))?'与线上内容一致。':'已保留本机改动，请核对后发布。');
      else {
        this.setData({screen:'conflict',conflicts:result.conflicts,unresolved:result.unresolved,loading:false,stale:true});
        top();
      }
    },
    resolveChanges() {
      const {remote,baseState,local,choices}=this.conflict;
      return this.merge(baseState,local,this.toState(remote),choices);
    },
    onChoice(e) {
      if (!this.conflict || !this.editable()) return;
      const {id,choice}=e.currentTarget.dataset;
      this.conflict.choices[id]=choice;
      const {conflicts,unresolved}=this.resolveChanges();
      this.setData({conflicts,unresolved});
    },
    onCombine() {
      if (!this.conflict || !this.editable()) return;
      const result=this.resolveChanges();
      if (result.unresolved) return;
      this.adopt(this.conflict.remote,result.draft,'已合并选择，请再核对一次。');
      top();
    },
    onRefresh() {
      if (this.data.pendingIssue && !this.data.pending && this.readPending()) return;
      return this.refresh(true);
    },
    onPreview() {
      if ((!this.data.dirty && !this.canPreviewLive) || this.data.stale) return;
      return this.guard(async rev=>{
        const payload={...this.payload(this.state),version:this.storedVersion};
        const plan=await preview(payload);
        if (!this.valid(rev)) return;
        this.proposal=this.data.dirty?{...payload,reviewVersion:plan.reviewVersion}:null;
        this.setData({screen:'review',review:this.previewState(plan),notice:''});
        top();
      });
    },
    onBack() {
      if (!this.editable()) return;
      this.onCloseBanner?.();
      this.proposal=null;
      this.conflict=null;
      this.setData({screen:'work',review:null,conflicts:[],unresolved:0,error:''});
      this.updateEditor(this.state,{});
      top();
    },
    onPublish() {
      if (!this.data.dirty || !this.proposal || !this.data.review || this.data.stale) return;
      return this.guard(async rev=>{
        const {confirmed}=await confirmSensitive({title:'发布'+title,content:this.data.review.prompt,confirmText:'确认发布'});
        if (!confirmed || !this.valid(rev) || !this.proposal) return;
        const payload=this.proposal;
        this.setData({busy:false});
        return this.persist(section,'',({requestKey})=>write({...payload,requestKey,confirmed:true}));
      });
    },
    onWriteError(err) {
      const stale=Number(err.code)===409;
      if (stale && this.data.screen==='review') {
        this.proposal=null;
        this.setData({screen:'work',review:null});
        this.updateEditor(this.state,{});
      }
      const error=err.message || '暂时无法完成，请重试';
      this.setData({error,stale:this.data.stale || stale,loading:false});
      this.$toast(error);
    },
    afterAbsent() {
      this.proposal=null;
      this.setData({screen:'work',review:null});
      return this.refresh(!!this.data.ready);
    },
    showReceipt(receipt,recovered=false) {
      this.savedReceipt=this.proposal=null;
      try {
        const key=this.draftKey();
        if (this.state && equal(wx.getStorageSync(key)?.state,this.raw(this.state))) wx.removeStorageSync(key);
      } catch (_) {}
      this.setData({dirty:false,screen:'work',review:null,ready:false,loading:false});
      this.protect();
      if (section==='label') events.emit('label-template:changed',{version:receipt.version});
      else {
        save('banners',null);
        events.emit('business:changed');
      }
      this.$toast((recovered?'已核实，':'')+'已发布版本 '+receipt.version,'success');
      top();
      return this.refresh();
    }
  };
}
module.exports={initial,publishing,top};

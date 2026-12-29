const {sales}=require('../../../api/index');
const {ROUTES}=require('../../../utils/router');
const {scan}=require('../../../utils/scan');
const {confirmSensitive}=require('../../../utils/confirm');
const submissions=require('../../../utils/sales-pending');
const events=require('../../../utils/events');
const network=require('../../../utils/network');
const {editor,select,refundInput,review,refundPrompt,code,reasons}=require('./dossier');
const top=()=>wx.pageScrollTo({scrollTop:0,duration:0});
const report=(page,error)=>{page.setData({error});top();};

const refund={
  onDisconnect() {
    if (!this.data.editor || this.data.pending) return;
    this.intent=null;
    this.setData({preview:null,stale:true,note:'已保留退款选择，请联网核对最新余额。'});
  },
  onReconnect() {
    if (this.idle() && !this.data.pending && !this.data.pendingIssue) return this.load(!!this.data.editor);
  },
  onRefund(e) {
    if (this.data.offline) return this.$toast('请联网后核对可退余额');
    if (!this.ready() || !this.data.canRefund || !this.data.detail.eligible || this.readPending()) return;
    if (this.data.privacy) return this.$toast('请先显示金额，核实可退余额');
    if (this.data.stale) return this.onRetry();
    const record=this.data.detail;
    const itemId=e?.currentTarget?.dataset.id || (record.eligible===1?record.items.find(row=>row.returnable)?.id:'');
    this.hidePhone();
    this.setData({editor:editor(record,itemId),preview:null,error:'',note:'',showSelected:false});
    top();
  },
  rebase(record) {
    const prev=this.data.editor;
    const next=editor(record,'',prev);
    this.intent=null;
    const removed=prev.picked-next.picked;
    this.setData({editor:next.items.length?next:null,preview:null,showSelected:false,
      note:next.items.length?'已按当前余额更新，'+(removed>0?'移除 '+removed+' 台不可退设备。':'')+'请重新核对退款。':'此单已没有可退设备。'});
  },
  editing() {
    return this.ready() && this.data.editor && !this.data.stale && !this.data.preview && !this.data.privacy;
  },
  onKind(e) {
    const {editor:form}=this.data,kind=e.currentTarget.dataset.value;
    if (!this.editing() || !['return','adjustment'].includes(kind) || form.kind===kind) return;
    const rows=form.items.map(row=>({...row,amount:'',selected:row.selected && (kind==='return' || row.remaining>0)}));
    this.setData({editor:select(rows,kind),showSelected:false,error:'',note:''});
  },
  onAll() {
    if (!this.editing()) return;
    const form=this.data.editor;
    const items=form.items.map(row=>({...row,selected:row.enabled && !form.all}));
    this.setData({editor:select(items,form.kind),showSelected:false,error:''});
  },
  onSelected() {
    if (this.editing() && this.data.editor.picked) this.setData({showSelected:!this.data.showSelected});
  },
  onItem(e) {
    if (!this.editing()) return;
    const form=this.data.editor;
    const i=Number(e.currentTarget.dataset.index);
    if (!form.items[i]?.enabled) return;
    const selected=!form.items[i].selected;
    const picked=form.picked+(selected?1:-1);
    this.setData({['editor.items['+i+'].selected']:selected,'editor.picked':picked,'editor.all':picked===form.available,
      showSelected:this.data.showSelected && picked>0,error:''});
  },
  onAmount(e) {
    if (!this.editing()) return;
    const i=Number(e.currentTarget.dataset.index);
    const row=this.data.editor.items[i];
    if (row?.selected && row.enabled)
      this.setData({['editor.items['+i+'].amount']:e.detail.value,error:''});
  },
  async onScan() {
    if (!this.editing()) return;
    this.setData({scanning:true,error:''});
    try {
      const raw=code(await scan());
      if (!this.alive() || this.data.privacy || !this.data.editor) return;
      if (!raw) return this.$toast('请扫描单台设备的完整标签');
      const rev=this.rev;
      const {list}=await sales.match(this.data.id,[raw]);
      if (!this.valid(rev) || this.data.privacy) return;
      const result=list[0];
      if (!result || result.state!=='matched') return this.$toast(reasons[result?.state] || '请扫描本单标签');
      const form=this.data.editor,i=form.items.findIndex(row=>row.id===result.itemId);
      if (i<0 || !form.items[i].enabled) return this.$toast('此设备当前不能办理这类退款');
      const was=form.items[i].selected;
      const picked=form.picked+(was?0:1);
      this.setData({['editor.items['+i+'].selected']:true,'editor.picked':picked,'editor.all':picked===form.available},
        ()=>wx.pageScrollTo({selector:'#back-'+i,offsetTop:-88,duration:150}));
      this.$toast((was?'已选过第 ':'已选第 ')+form.items[i].position+' 台');
    } catch(error) {
      if (this.alive() && !/cancel/.test(error.errMsg || '')) this.$toast(error.message || '扫码未完成，请手动选择');
    } finally {if (this.__authOk && !this.destroyed) this.setData({scanning:false});}
  },
  onClose() {
    if (!this.idle()) return;
    this.intent=null;
    this.setData({editor:null,preview:null,error:'',note:'',showSelected:false});
    top();
    if (this.data.stale) return this.load();
  },
  onEditRefund() {
    if (!this.idle()) return;
    this.intent=null;
    this.setData({preview:null,error:''});
    top();
    if (this.data.stale) return this.load(true);
  },
  async onReviewRefund() {
    if (this.data.offline || !this.editing() || this.readPending()) return;
    const epoch=network.epoch();
    const rev=++this.rev;
    this.setData({busy:true,error:'',note:''});
    try {
      const data=refundInput(this.data.editor);
      const plan=await sales.refundPreview(this.data.id,data);
      if (!this.valid(rev) || this.data.privacy || network.changed(epoch)) return;
      const preview=review(this.data.detail,plan);
      if (preview.balanceChanged) {
        this.setData({stale:true});
        throw Error('核对期间发生过退款，请先更新余额');
      }
      this.intent={...data,reviewVersion:plan.reviewVersion};
      this.setData({preview});
      top();
    } catch(error) {
      if (this.valid(rev)) {
        if (Number(error.code)===409) this.setData({stale:true});
        report(this,error.message || '未能核对退款');
      }
    } finally {if (this.valid(rev)) this.setData({busy:false});}
  },
  async onSubmitRefund() {
    const {preview,id,privacy,stale}=this.data;
    if (this.data.offline || !this.ready() || privacy || stale || !preview || !this.intent || this.readPending()) return;
    const rev=++this.rev;
    this.setData({saving:true,error:'',note:''});
    let pending,complete;
    try {
      const {confirmed,reason}=await confirmSensitive({
        title:preview.kind==='return'?'确认已办理退货退款':'确认已办理差价退款',
        content:refundPrompt(preview),needReason:true,confirmText:'登记退款'
      });
      if (!confirmed || !this.valid(rev) || this.data.privacy || !this.intent || this.data.stale || this.data.offline) return;
      pending=submissions.begin(this.actor,'refund',id);
      const receipt=await sales.refund(id,{...this.intent,confirmed,reason,requestKey:pending.requestKey});
      if (receipt?.id!==id || !receipt.refundId || receipt.amount!==preview.total || receipt.kind!==preview.kind)
        throw Error('未收到完整退款回执');
      submissions.finish(this.actor,pending);
      complete=receipt;
      events.emit('inventory:changed',{saleId:id});
    } catch(error) {
      if (pending && submissions.rejected(error)) submissions.finish(this.actor,pending);
      if (this.__authOk && !this.destroyed) {
        if (!this.readPending()) this.setData({error:error.message || '未能登记退款',stale:Number(error.code)===409});
        if (this.alive()) top();
      }
    } finally {if (this.__authOk && !this.destroyed) this.setData({saving:false});}
    if (complete && this.__authOk && !this.destroyed)
      return this.afterRefund('已登记本次退款，下方可查看逐台明细',complete.refundId);
  },
  async afterRefund(note,eventId='') {
    this.intent=null;
    this.refreshNeeded=true;
    this.setData({detail:null,pending:null,editor:null,preview:null,error:'',note,tab:'events',eventId,showSelected:false});
    if (this.alive()) {top();await this.load();}
  },
  async onReconcile() {
    const {pending,id}=this.data;
    if (!this.idle() || !pending) return;
    if (pending.orderId!==id) return this.$go(ROUTES.SALES_DETAIL,{id:pending.orderId});
    if (this.data.offline) return;
    const rev=++this.rev;
    this.setData({saving:true,error:''});
    let result;
    try {
      result=await submissions.check(this.actor,pending,sales.reconcile,()=>this.valid(rev));
    } catch(error) {
      if (this.__authOk && !this.destroyed) this.setData({error:error.message || '暂时无法确认，请再核对一次'});
    } finally {if (this.__authOk && !this.destroyed) this.setData({saving:false});}
    if (!result || !this.__authOk || this.destroyed) return;
    const committed=result.state==='committed';
    if (committed) events.emit('inventory:changed',{saleId:id});
    return this.afterRefund(committed?'原退款已入账，无需再次操作。':'退款未入账，请核实线下退款再登记。');
  }
};
module.exports={refund};

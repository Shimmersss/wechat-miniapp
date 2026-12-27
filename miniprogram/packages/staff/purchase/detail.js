const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES, redirect } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { confirmSensitive } = require('../../../utils/confirm');
const events = require('../../../utils/events');
const pending = require('../../../utils/purchase-pending');
const media = require('../../../utils/media');
const { access,validId,record,validTracking,CARRIERS,parcelMethods } = require('./common');
const journal = require('./receipts');

createPage({
  requireStaff:true,permission:[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE],...journal.methods,...parcelMethods,
  data:{ ...journal.state,id:'',detail:null,loading:false,saving:false,uploading:false,
    tab:'lines',error:'',issue:'',stale:false,action:'',sheet:'',expanded:false,pending:null,
    parcel:null,carriers:CARRIERS,receiving:null,photo:null,note:'',canEdit:false,canRemove:false },
  onLoad(query) {
    const tab=['lines','shipments','journal'].includes(query.tab)?query.tab:'lines';
    this.setData({...access(this.data.user),id:query.id||'',tab,kind:query.kind==='todo'?'todo':'all'});
  },
  onShow() {
    this.readPending();
    if (!this.data.sheet && !this.data.saving) return this.reload();
  },
  onHide() { this.invalidateHistory(); },
  onUnload() { this.invalidateHistory(); this.evidenceRev=(this.evidenceRev||0)+1; },
  onPullDownRefresh() {
    return (this.data.saving || this.data.sheet ? Promise.resolve() : this.reload()).finally(()=>wx.stopPullDownRefresh());
  },
  onReachBottom() {
    const d=this.data;
    if (this.idle() && d.tab==='journal' && d.historyMore && !d.historyLoading && !d.historyError) return this.loadHistory(false);
  },
  idle() { return this.__authOk && !this.data.sheet && !this.data.loading && !this.data.saving && !this.data.error && !this.data.stale && !!this.data.detail; },
  parcelLocked() { return !this.__authOk || this.data.saving || this.data.uploading; },
  readPending() {
    try { this.setData({pending:pending.read(this.data.user,'accept')}); }
    catch(error) { this.setData({pending:{label:'验收记录',error:error.message}}); }
  },
  hasPending() {
    this.readPending();
    if (!this.data.pending) return false;
    this.$toast('请先到采购列表核对上次验收');
    return true;
  },
  async onCheck() {
    const row=this.data.pending;
    if (!this.idle() || !row || row.error) return;
    this.setData({saving:true,error:''});
    try {
      const result=await pending.check(this.data.user,row);
      if (!this.__authOk) return;
      this.readPending();
      if (result && row.poId!==this.data.id) return this.$go(ROUTES.PURCHASE_DETAIL,{id:row.poId,tab:'journal'});
      this.$toast(result?'已确认验收记录':'原提交未写入，可继续验收');
      await this.reload();
    } catch(error) { if (this.__authOk) this.$toast(error.message); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  },
  onReload() {
    if (this.data.saving || this.data.uploading) return;
    this.close();
    return this.reload();
  },
  async reload() {
    if (!validId(this.data.id)) return this.setData({error:'采购单编号无效'});
    const rev=this.rev=(this.rev||0)+1;
    this.invalidateHistory();
    this.setData({loading:true,error:'',stale:false});
    try {
      const detail=record(await api.purchase.detail(this.data.id,{view:'overview'}));
      if (rev!==this.rev || !this.__authOk) return;
      const canEdit=this.data.canCreate && detail.status==='pending_ship' && detail.supplierId && detail.freight!==undefined;
      const action=this.actionFor(this.data.tab,detail,canEdit);
      this.setData({detail,canEdit:!!canEdit,canRemove:!!detail.canVoid && this.data.boss,action,counts:null});
      if (this.data.tab==='journal') await this.loadHistory();
    } catch(error) {
      if (rev===this.rev && this.__authOk) this.setData({error:error.message,detail:null,history:[],action:''});
    } finally { if (rev===this.rev && this.__authOk) this.setData({loading:false}); }
  },
  actionFor(tab,row,canEdit) {
    const canAdd=this.data.canManage && !row.finished;
    const canReceive=row.signedCount<row.shipments.length;
    if (tab==='shipments' && canAdd) return 'add';
    if (row.ready && this.data.canAccept) return 'accept';
    if (row.unresolved && tab!=='journal') return 'issues';
    if (tab!=='shipments' && canReceive) return 'receive';
    if (canAdd && !row.shipments.length) return 'add';
    if (tab!=='journal' && row.received) return 'review';
    return canEdit?'edit':'';
  },
  onTab(e) {
    const tab=e.currentTarget.dataset.value;
    if (!this.idle() || !['lines','shipments','journal'].includes(tab)) return;
    return this.switchTab(tab,'all');
  },
  switchTab(tab,kind='all') {
    this.invalidateHistory();
    this.setData({tab,kind,history:[],counts:null,historyMore:false,historyTotal:null,search:'',keyword:'',
      action:this.actionFor(tab,this.data.detail,this.data.canEdit)});
    wx.pageScrollTo({scrollTop:0,duration:0});
    if (tab==='journal') return this.loadHistory();
  },
  onIssues() { if (this.idle()) return this.switchTab('journal','todo'); },
  onExpand() { this.setData({expanded:!this.data.expanded}); },
  onCopy(e) {
    const {id}=e.currentTarget.dataset;
    const value=id?this.data.detail.shipments.find(s=>s.id===id)?.trackingNo:this.data.detail.no;
    if (value) wx.setClipboardData({data:value});
  },
  onSupplier() {
    const {detail}=this.data;
    if (detail.supplierId && detail.supplierActive && this.data.canSupplier) this.$go(ROUTES.SUPPLIERS,{id:detail.supplierId});
  },
  onEdit() {
    if (this.idle() && this.data.canEdit) this.$go(ROUTES.PURCHASE_EDIT,{id:this.data.id});
  },
  onAccept(e) {
    if (!this.idle() || !this.data.canAccept || !this.data.detail.ready || this.hasPending()) return;
    this.$go(ROUTES.ACCEPTANCE,{poId:this.data.id,lineId:e.currentTarget.dataset.line});
  },
  onAddShipment() {
    if (this.idle() && this.data.canManage && !this.data.detail.finished)
      this.setData({sheet:'parcel',parcel:{carrier:CARRIERS[0].value,trackingNo:''},issue:''});
  },
  onReceive(e) {
    if (!this.idle()) return;
    const receiving=this.data.detail.shipments.find(s=>s.id===e.currentTarget.dataset.id && !s.signed);
    if (receiving) this.setData({sheet:'receive',receiving,note:'',photo:null,issue:''});
  },
  parcelChanged() {
    const {note,photo,parcel}=this.data;
    return !!(note || photo || parcel?.trackingNo || (parcel && parcel.carrier!==CARRIERS[0].value));
  },
  change(patch) {
    this.setData(patch);
    this.$warnOnLeave(this.parcelChanged()?'运单或签收信息尚未保存，离开将丢失本次录入。':'');
  },
  onNote(e) { if (!this.parcelLocked()) this.change({note:e.detail.value}); },
  async onPhoto() {
    if (this.parcelLocked() || !this.data.receiving || this.data.photo) return;
    this.setData({uploading:true,issue:''});
    try {
      const [photo]=await media.pickAndUpload({count:1,scope:'internal',purpose:'acceptance_receipt'});
      if (this.__authOk && photo?.fileId) this.change({photo});
    } catch(error) {
      if (this.__authOk && !String(error.errMsg||'').includes('cancel')) this.setData({issue:error.message||'凭证上传失败'});
    } finally { if (this.__authOk) this.setData({uploading:false}); }
  },
  onRemovePhoto() { if (!this.parcelLocked()) this.change({photo:null}); },
  onPreview(e) {
    const {source,id,index}=e.currentTarget.dataset;
    const files=source==='upload'?[this.data.photo]:source==='parcel'?
      [this.data.detail.shipments.find(s=>s.id===id)?.receipt]:this.data.evidence?.[source]||[];
    const urls=files.map(f=>f?.url).filter(Boolean);
    if (urls.length) wx.previewImage({urls,current:urls[Number(index)||0],fail:()=>this.$toast('图片链接已失效，请刷新后重试')});
  },
  async onClose() {
    if (this.parcelLocked() || this.discarding) return;
    if (this.parcelChanged()) {
      this.discarding=true;
      const {confirmed}=await confirmSensitive({title:'放弃本次填写？',content:'尚未提交的运单和签收信息不会保留。',confirmText:'放弃'});
      this.discarding=false;
      if (!confirmed || !this.__visible || this.parcelLocked()) return;
    }
    this.close();
  },
  close() {
    this.$warnOnLeave();
    this.evidenceRev=(this.evidenceRev||0)+1;
    this.setData({sheet:'',parcel:null,receiving:null,note:'',issue:'',photo:null,evidence:null,selected:null,full:false,fetching:false});
  },
  changed() {
    this.close();
    this.setData({stale:true,history:[],action:'',error:'采购单已有变化，请刷新后核对'});
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  failure(error) {
    if (!this.__authOk) return;
    if ([404,409].includes(Number(error.code)) || !error.code || Number(error.code)>=500) {
      this.changed();
      if (this.__authOk) this.setData({error:(error.code===409?error.message:'尚未确认操作结果')+'，请刷新采购单核对'});
    } else if (this.data.sheet) this.setData({issue:error.message});
    else this.$toast(error.message);
  },
  async onSaveShipment() {
    const {detail,parcel,receiving,photo,note}=this.data;
    if (this.parcelLocked() || !parcel && !receiving) return;
    if (parcel && !validTracking(parcel.trackingNo)) return this.setData({issue:'请填写 8～40 位字母或数字的运单号'});
    this.setData({saving:true,issue:''});
    try {
      const confirm=await confirmSensitive(receiving?{
        title:'登记实际签收',content:receiving.label+' '+receiving.trackingNo+'\n请确认已收到本包裹。签收后还需逐台验收入库。',
        needReason:true,confirmText:'已收到'
      }:{
        title:'确认绑定运单',content:parcel.trackingNo+(detail.status==='pending_ship'?'\n绑定后采购明细将锁定。':''),confirmText:'绑定'
      });
      if (!confirm.confirmed || !this.__authOk || !this.__visible) return;
      if (receiving) await api.purchase.receiveShipment(receiving.id,{
        reason:confirm.reason,version:detail.version,note:note.trim(),...(photo?{receiptFileId:photo.fileId}:{})
      });
      else await api.purchase.addShipment(detail.id,{...parcel,version:detail.version});
      if (!this.__authOk) return;
      this.close();
      this.setData({tab:'shipments'});
      await this.reload();
      this.$toast(receiving?'已登记签收':'已绑定运单','success');
    } catch(error) { this.failure(error); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  },
  async onRemove() {
    if (!this.idle() || !this.data.canRemove) return;
    const {detail}=this.data;
    this.setData({saving:true});
    try {
      const decision=await confirmSensitive({title:'确认删除采购单',needReason:true,confirmText:'删除',
        content:detail.no+' 将从列表移除，释放运单号及未入库的异常串码。已入库的 '+detail.accepted+' 台设备和审计记录仍会保留。'});
      if (!decision.confirmed || !this.__authOk || !this.__visible) return;
      await api.purchase.remove(detail.id,{reason:decision.reason,version:detail.version});
      events.emit('purchase:changed',{id:detail.id});
      events.emit('inventory:changed',{purchaseId:detail.id});
      if (!this.__authOk) return;
      this.setData({detail:null,action:'',canRemove:false});
      this.$toast('采购单已删除');
      if (this.__visible) {
        if (getCurrentPages().length>1) this.$back(); else redirect(ROUTES.PURCHASE_LIST);
      }
    } catch(error) { this.failure(error); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  }
});

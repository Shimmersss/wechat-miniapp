const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { confirmSensitive } = require('../../../utils/confirm');
const handling = require('./handling');
const pending = require('../../../utils/purchase-pending');
const media = require('../../../utils/media');
const { access,validId,record,validTracking,CARRIERS,parcelMethods } = require('./common');
const journal = require('./receipts');

createPage({
  requireStaff:true,permission:[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE],...journal.methods,...handling.methods,...parcelMethods,
  data:{ ...journal.state,...handling.state,id:'',detail:null,loading:false,saving:false,uploading:false,
    tab:'lines',shipmentId:'',error:'',issue:'',stale:false,action:'',sheet:'',expanded:false,pending:null,
    parcel:null,carriers:CARRIERS,receiving:null,photo:null,note:'',canEdit:false,canRemove:false },
  onLoad(query) {
    const tab=['lines','shipments','journal'].includes(query.tab)?query.tab:'lines';
    const shipmentId=tab==='shipments' && validId(query.shipmentId) ? query.shipmentId : '';
    this.setData({...access(this.data.user),id:query.id||'',tab,shipmentId,kind:query.kind==='todo'?'todo':'all'});
  },
  onShow() {
    this.readPending();
    this.readWork();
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
  idle() { return this.__authOk && !this.data.hold && !this.data.sheet && !this.data.loading && !this.data.saving && !this.data.error && !this.data.stale && !!this.data.detail; },
  parcelLocked() { return !this.__authOk || this.data.saving || this.data.uploading || !!this.data.work; },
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
    if (this.data.hold) return;
    if (!validId(this.data.id)) return this.setData({error:'采购单编号无效'});
    const rev=this.rev=(this.rev||0)+1;
    this.invalidateHistory();
    this.setData({loading:true,error:'',stale:false});
    try {
      const detail=record(await api.purchase.detail(this.data.id,{view:'overview'}));
      if (rev!==this.rev || !this.__authOk) return;
      const canEdit=this.data.canCreate && detail.status==='pending_ship' && detail.supplierId && detail.freight!==undefined;
      const action=this.actionFor(this.data.tab,detail,canEdit);
      const match=this.data.shipmentId;
      if (match) {
        const hit=detail.shipments.find(x=>x.id===match);
        if (hit) detail.shipments=[hit,...detail.shipments.filter(x=>x!==hit)];
        else {
          this.setData({shipmentId:''});
          this.$toast('原运单已变化，请重新核对');
        }
      }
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
    if (this.idle() && this.data.canManage && !this.data.detail.finished && !this.hasWork())
      this.setData({sheet:'parcel',parcel:{carrier:CARRIERS[0].value,trackingNo:''},issue:''});
  },
  onReceive(e) {
    if (!this.idle() || this.hasWork()) return;
    const receiving=this.data.detail.shipments.find(s=>s.id===e.currentTarget.dataset.id && !s.signed);
    if (receiving) this.setData({sheet:'receive',receiving,note:'',photo:null,issue:''});
  },
  parcelChanged() {
    const {note,photo,parcel}=this.data;
    return !!(note || photo || parcel?.trackingNo || (parcel && parcel.carrier!==CARRIERS[0].value));
  },
  change(patch) {
    this.setData(patch);
    const item=this.data.parcel?'运单号':this.data.receiving?'签收资料':'异常处理说明';
    this.$warnOnLeave(this.parcelChanged()?item+'尚未保存，离开将丢失录入内容。':'');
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
    if (!this.__authOk || this.data.saving || this.data.uploading || this.discarding) return;
    if (this.parcelChanged()) {
      this.discarding=true;
      const {confirmed}=await confirmSensitive({title:this.data.work?'收起并稍后核对？':'放弃本次填写？',
        content:this.data.work?'本机只保留核对编号。可从采购列表核对原提交，填写内容不会保留。':'未提交的填写内容不会保留。',
        confirmText:this.data.work?'稍后核对':'放弃'});
      this.discarding=false;
      if (!confirmed || !this.__visible || this.data.saving || this.data.uploading) return;
    }
    const refresh=this.refreshOnDismiss;
    this.close();
    if (refresh) await this.reload();
  },
  close() {
    this.refreshOnDismiss=false;
    this.$warnOnLeave();
    this.evidenceRev=(this.evidenceRev||0)+1;
    this.setData({sheet:'',parcel:null,receiving:null,conflict:false,decision:'',note:'',issue:'',photo:null,evidence:null,selected:null,full:false,fetching:false});
  },
  changed() {
    this.close();
    this.setData({stale:true,history:[],action:'',error:'采购单已有变化，请刷新后核对'});
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  async onSaveShipment() {
    const {detail,parcel,receiving,photo,note}=this.data;
    if (this.parcelLocked() || this.data.conflict || !parcel && !receiving) return;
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
      if (receiving) await this.writeWork('receive',requestKey=>api.purchase.receiveShipment(receiving.id,{
        requestKey,reason:confirm.reason,version:detail.version,note:note.trim(),...(photo?{receiptFileId:photo.fileId}:{})
      }));
      else await this.writeWork('bind',requestKey=>api.purchase.addShipment(detail.id,{...parcel,version:detail.version,requestKey}));
    } catch(error) { this.failure(error); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  },
  async onRemove() {
    if (!this.idle() || !this.data.canRemove || this.hasWork()) return;
    const {detail}=this.data;
    this.setData({saving:true});
    try {
      const decision=await confirmSensitive({title:'确认删除采购单',needReason:true,confirmText:'删除',
        content:detail.no+' 将从列表移除，释放运单号及未入库的异常串码。已入库的 '+detail.accepted+' 台设备和审计记录仍会保留。'});
      if (!decision.confirmed || !this.__authOk || !this.__visible) return;
      await this.writeWork('void',requestKey=>api.purchase.remove(detail.id,{requestKey,reason:decision.reason,version:detail.version}));
    } catch(error) { this.failure(error); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  }
});

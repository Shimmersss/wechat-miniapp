const {createPage}=require('../../../utils/page');
const api=require('../../../api/index');
const {PERM}=require('../../../constants/roles');
const {can}=require('../../../utils/permission');
const {SALES_STATUS,SETTLEMENT_STATUS}=require('../../../constants/status');
const {ROUTES}=require('../../../utils/router');
const {confirmSensitive}=require('../../../utils/confirm');
const events=require('../../../utils/events');
const theme=require('../../../utils/theme');
const media=require('../../../utils/media');
const submissions=require('../../../utils/sales-pending');
const {decorate}=require('./dossier');
const {refund}=require('./refund-flow');

const top=()=>wx.pageScrollTo({scrollTop:0,duration:0});
createPage({
  ...refund,
  requireStaff:true,permission:[PERM.SALES_CREATE,PERM.REFUND,PERM.STATS_VIEW],
  data:{
    id:'',detail:null,error:'',note:'',loading:false,saving:false,busy:false,scanning:false,
    editor:null,preview:null,pending:null,pendingIssue:'',uploading:false,tab:'items',
    phone:'',expanded:'',eventId:'',showSelected:false,stale:false,
    statusMap:SALES_STATUS,settlementMap:SETTLEMENT_STATUS,dark:theme.get()==='dark'
  },
  onLoad(query) {
    this.actor=this.data.user;
    this.rev=0;
    const allow=p=>can(this.actor,p);
    const canReceipt=allow([PERM.SALES_CREATE,PERM.REFUND]);
    this.setData({
      id:query.id || '',canRefund:allow(PERM.REFUND),canReceipt,canInventory:allow(PERM.INVENTORY_VIEW),
      canAudit:allow(PERM.AUDIT_VIEW),canConsult:allow(PERM.CONSULT_MANAGE),
      canAgents:allow([PERM.AGENT_REVIEW,PERM.AGENT_SETTLE,PERM.SALES_CREATE]),
      eventId:query.refundId || '',tab:query.refundId?'events':query.tab==='proofs'?'proofs':'items'
    });
    this.off=events.on('inventory:changed',()=>{
      if (!this.__visible && this.__authOk) this.refreshNeeded=true;
    });
  },
  onShow() {
    this.setData({dark:theme.get()==='dark',...(this.data.privacy && this.data.editor?{error:''}:{})});
    if (this.data.saving || this.data.busy || this.data.uploading || this.data.scanning) return;
    const old=this.data.pending;
    const pending=this.readPending();
    if (pending && this.data.pending?.orderId===this.data.id) return;
    if (this.refreshNeeded || !this.data.detail || old) return this.load(!!this.data.editor);
  },
  onHide() {
    this.rev++;
    this.hidePhone();
    this.setData({loading:false,busy:false});
  },
  onUnload() {
    this.rev++;
    this.destroyed=true;
    clearTimeout(this.phoneTimer);
    this.off?.();
  },
  async onPullDownRefresh() {
    try {
      if (this.idle() && !this.data.preview) return await this.load(!!this.data.editor);
    } finally {wx.stopPullDownRefresh();}
  },
  alive() {return this.__visible && this.__authOk && !this.destroyed;},
  valid(rev) {return this.alive() && this.rev===rev;},
  idle() {
    const d=this.data;
    return this.alive() && !d.loading && !d.saving && !d.uploading && !d.busy && !d.scanning;
  },
  ready() {
    return this.idle() && this.data.detail && !this.data.pending && !this.data.pendingIssue;
  },
  readPending() {
    try {
      const pending=submissions.read(this.actor,'refund');
      this.setData({pending,pendingIssue:'',...(pending?{editor:null,preview:null}:{})});
      return !!pending;
    } catch(error) {
      this.setData({pendingIssue:error.message || '无法读取本机退款记录',editor:null,preview:null});
      return true;
    }
  },
  onRetry() {
    if (!this.idle()) return;
    if (this.readPending()) return;
    return this.load(!!this.data.editor);
  },
  async load(keepEditor=false) {
    if (!this.idle()) return;
    const rev=++this.rev;
    this.hidePhone();
    this.setData({loading:true,error:''});
    try {
      if (!this.data.id) throw Error('缺少销售单编号');
      const data=decorate(await api.sales.record(this.data.id));
      if (!this.valid(rev)) return;
      this.refreshNeeded=false;
      const proof=this.pendingProofs;
      this.pendingProofs=null;
      this.setData({detail:data,stale:false,
        ...(proof?{note:proof.every(id=>data.receipts.some(r=>r.fileId===id))?'已核实，凭证已关联到此单':'尚未核实全部凭证，请先检查凭证清单'}:{})});
      if (keepEditor && this.data.editor) this.rebase(data);
    } catch(error) {
      if (this.valid(rev)) this.setData({error:error.message || '读取失败，请重试',stale:true});
    } finally {if (this.valid(rev)) this.setData({loading:false});}
  },
  onPrivacy() {
    if (!this.idle()) return;
    this.hidePhone();
    this.togglePrivacy();
    if (this.data.editor && this.data.privacy) this.setData({error:''});
  },
  hidePhone() {
    clearTimeout(this.phoneTimer);
    if (this.data.phone) this.setData({phone:''});
  },
  async onPhone() {
    if (!this.ready() || !this.data.detail.phoneTail || this.data.privacy) return;
    if (this.data.phone) return this.hidePhone();
    const rev=++this.rev;
    this.setData({busy:true,error:''});
    try {
      const {phone}=await api.sales.contact(this.data.id);
      if (!this.valid(rev) || this.data.privacy) return;
      this.setData({phone});
      this.phoneTimer=setTimeout(()=>this.hidePhone(),30000);
    } catch(error) {
      if (this.valid(rev)) this.$toast(error.message);
    } finally {if (this.valid(rev)) this.setData({busy:false});}
  },
  onCall() {
    if (!this.ready() || !this.data.phone || this.data.privacy) return;
    wx.makePhoneCall({phoneNumber:this.data.phone});
  },
  onTab(e) {
    const tab=e.currentTarget.dataset.key;
    if (!this.idle() || !this.data.detail?.tabs.some(t=>t.key===tab)) return;
    this.hidePhone();
    this.setData({tab,expanded:''});
    top();
  },
  onExpand(e) {
    const id=e.currentTarget.dataset.id;
    if (this.idle()) this.setData({expanded:this.data.expanded===id?'':id});
  },
  onEvent(e) {
    const id=e.currentTarget.dataset.id;
    if (this.idle()) this.setData({eventId:this.data.eventId===id?'':id});
  },
  onLine(e) {
    const id=e.currentTarget.dataset.id;
    if (!this.idle()) return;
    this.setData({tab:'items',expanded:id},()=>wx.pageScrollTo({selector:'#item-'+id,offsetTop:-72,duration:150}));
  },
  onCopy() {
    if (this.data.detail) wx.setClipboardData({data:this.data.detail.no});
  },
  onTicket() {
    if (this.ready() && this.data.canReceipt) this.$go(ROUTES.SALES_TICKET,{id:this.data.id});
  },
  onAudit() {
    if (this.idle() && this.data.canAudit) this.$go(ROUTES.AUDIT,{objectId:this.data.id});
  },
  onUnit(e) {
    if (this.idle() && this.data.canInventory) this.$go(ROUTES.INVENTORY_DETAIL,{id:e.currentTarget.dataset.id});
  },
  onAgent(e) {
    if (this.idle() && this.data.canAgents) this.$go(ROUTES.AGENT_ORDERS_ADMIN,{orderId:e.currentTarget.dataset.id});
  },
  onReferral() {
    if (this.idle() && this.data.canConsult && this.data.detail?.customerRequestId)
      this.$go(ROUTES.CUSTOMER_REQUEST_DETAIL,{id:this.data.detail.customerRequestId});
  },
  async onPreviewReceipt(e) {
    if (!this.ready() || this.data.privacy) return;
    const rev=++this.rev,id=e.currentTarget.dataset.id;
    if (!this.data.detail.receipts.some(row=>row.fileId===id)) return;
    this.setData({busy:true});
    try {
      const file=await api.file.detail(id);
      if (!this.valid(rev) || this.data.privacy) return;
      wx.previewImage({current:file.url,urls:[file.url]});
    } catch(error) {
      if (this.valid(rev)) this.$toast(error.message || '凭证暂时不可用');
    } finally {if (this.valid(rev)) this.setData({busy:false});}
  },
  async onAddReceipts() {
    const {canReceipt,editor,detail,privacy,id}=this.data;
    if (!this.ready() || !canReceipt || editor || privacy) return;
    const room=Math.min(9,20-detail.receipts.length);
    if (room<1) return this.$toast('每张销售单最多 20 张收款凭证');
    this.setData({uploading:true,error:'',note:''});
    try {
      const files=await media.pickAndUpload({count:room,scope:'internal',purpose:'sales_receipt'});
      if (!this.alive() || !files.length || this.data.privacy) return;
      const rev=this.rev;
      const {confirmed,reason}=await confirmSensitive({
        title:'补传收款凭证',content:'为本单补传 '+files.length+' 张图片，仅供店内核对。',needReason:true,confirmText:'补传'
      });
      if (!confirmed || !this.valid(rev) || this.data.privacy || this.readPending()) return;
      this.pendingProofs=files.map(f=>f.fileId);
      this.refreshNeeded=true;
      await api.sales.addReceipts(id,{receipts:this.pendingProofs.map(fileId=>({fileId})),reason});
    } catch(error) {
      if (this.alive() && !/cancel/.test(error.errMsg || '') && !this.pendingProofs) this.setData({error:error.message || '凭证上传失败'});
    } finally {
      if (this.__authOk && !this.destroyed) this.setData({uploading:false});
      if (this.alive() && this.pendingProofs) await this.load();
    }
  }
});

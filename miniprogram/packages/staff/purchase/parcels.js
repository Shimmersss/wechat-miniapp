const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { confirmSensitive } = require('../../../utils/confirm');
const { scan } = require('../../../utils/scan');
const media = require('../../../utils/media');
const pending = require('../../../utils/purchase-pending');
const { access } = require('./common');
const queue = require('./parcel-queue');

const sheet = { sheet:'', text:'', item:null, note:'', photo:null, issue:'' };
const empty = { ...queue.summarize([]), recent:'', stage:'collect', error:'', stale:false,
  result:null, groups:[], reviewVersion:'', undo:null, checked:false, pending:null, ...sheet };
createPage({
  requireStaff:true, permission:[PERM.PURCHASE_MANAGE,PERM.ACCEPTANCE],
  data:{ ...empty, limit:queue.LIMIT, dark:false, loading:false, saving:false, uploading:false },
  onLoad() { this.serial=0; this.setData(access(this.data.user)); },
  onShow() {
    if (!this.canAct() || this.scanning || this.choosing) return;
    this.readPending();
    if (!this.data.pending && !this.data.sheet && this.data.rows.length && this.data.stage==='collect')
      return this.preview(this.data.rows,this.data.filter);
  },
  onPullDownRefresh() {
    const reload=this.collecting() && this.data.rows.length ? this.preview(this.data.rows,this.data.filter) : Promise.resolve();
    return reload.finally(()=>wx.stopPullDownRefresh());
  },
  readPending() {
    try { this.setData({pending:pending.read(this.data.user,'batchReceive')}); }
    catch(error) { this.setData({pending:{error:error.message}}); }
    return this.data.pending;
  },
  warn() {
    const d=this.data;
    this.$warnOnLeave(d.rows.length || d.text.trim() ?
      (d.pending?'核对编号会保留，本批输入不会保留。':'离开将丢失本批尚未提交的运单和签收资料。'):'');
  },
  canAct() { return this.__authOk && !this.data.loading && !this.data.saving && !this.data.uploading; },
  collecting() {
    return this.canAct() && !this.scanning && !this.choosing && !this.data.sheet && !this.data.pending && this.data.stage==='collect';
  },
  findRow(e) { return this.data.rows.find(x=>x.key===e.currentTarget.dataset.key); },
  async preview(items,filter='all',review=false,patch={}) {
    const rows=items.map(queue.draft);
    const original=this.data.reviewVersion;
    if (!rows.length) {
      this.setData({...empty,...patch});
      this.warn();
      return;
    }
    this.setData({ ...sheet,...queue.summarize(rows,filter),stage:'collect',groups:[],error:'',loading:true,
      reviewVersion:'',checked:false,stale:false,...patch });
    this.warn();
    try {
      const plan=await api.purchase.previewParcels({items:rows.map(r=>queue.input(r))});
      if (!this.__authOk) return;
      const view=queue.checked(rows,plan,filter);
      if (review && view.reviewVersion && original===view.reviewVersion) {
        this.setData({...view,filter:'all',stage:'review',groups:queue.byOrder(view.rows),undo:null,checked:true});
      } else {
        this.setData({...view,filter:review && view.blocked?'issues':view.filter,checked:true,
          error:review?'包裹或采购进度有变化，请核对最新清单。':''});
      }
    } catch(error) {
      if (this.__authOk) this.setData({error:error.message,stale:true});
    } finally { if (this.__authOk) this.setData({loading:false}); }
  },
  onRetry() { if (this.collecting() && this.data.rows.length) return this.preview(this.data.rows,this.data.filter); },
  add(codes) {
    const next=codes.map(trackingNo=>({key:'p'+(++this.serial),trackingNo}));
    wx.pageScrollTo({scrollTop:0,duration:0});
    return this.preview(this.data.rows.concat(next),'all',false,{undo:null,recent:next[0].key});
  },
  async onScan() {
    if (!this.collecting() || this.data.rows.length>=queue.LIMIT) return;
    this.scanning=true;
    try {
      const input=await scan({scanType:['barCode']});
      if (!this.__authOk || !this.__visible) return;
      const codes=queue.parse(input,1);
      return await this.add(codes);
    } catch(error) {
      if (this.__authOk && !String(error.errMsg||'').includes('cancel')) this.$toast(error.message||'可改用手动输入');
    } finally { this.scanning=false; }
  },
  onManual() {
    if (this.collecting() && this.data.rows.length<queue.LIMIT)
      this.setData({...sheet,sheet:'manual'});
  },
  onText(e) {
    if (!this.canAct() || this.data.sheet!=='manual') return;
    this.setData({text:e.detail.value,issue:''});
    this.warn();
  },
  onAdd() {
    if (!this.canAct() || this.data.sheet!=='manual') return;
    try { return this.add(queue.parse(this.data.text,queue.LIMIT-this.data.rows.length)); }
    catch(error) { this.setData({issue:error.message}); }
  },
  async onDismiss() {
    if (!this.canAct() || this.choosing) return;
    const {item,text,photo,note}=this.data;
    if (text.trim() || item && (item.photo?.fileId!==photo?.fileId || note!==item.note)) {
      this.choosing=true;
      const {confirmed}=await confirmSensitive({title:'放弃刚才的填写？',content:'已经加入清单的包裹仍会保留。',confirmText:'放弃'});
      this.choosing=false;
      if (!confirmed || !this.__authOk || !this.__visible) return;
    }
    this.setData(sheet);
    this.warn();
  },
  onFilter(e) {
    const filter=e.currentTarget.dataset.value;
    if (!this.collecting() || !['all','issues','ready'].includes(filter)) return;
    this.setData(queue.summarize(this.data.rows,filter));
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  onCarrier(e) {
    if (!this.collecting()) return;
    const row=this.findRow(e), choice=e.currentTarget.dataset.value;
    if (!row || row.attachmentId || row.choice===choice || !row.options?.some(x=>x.carrier===choice)) return;
    return this.preview(this.data.rows.map(x=>x.key===row.key?{...x,choice}:x),'all',false,{undo:null});
  },
  onRemove(e) {
    if (!this.collecting()) return;
    const row=this.findRow(e);
    if (!row) return;
    return this.remove([row]);
  },
  onTrim() {
    if (!this.collecting() || !this.data.checked || !this.data.ready || !this.data.blocked) return;
    return this.remove(this.data.rows.filter(x=>x.state!=='ready'));
  },
  async remove(discarded) {
    const rows=this.data.rows;
    if (discarded.length>1 || discarded.some(x=>x.photo || x.note)) {
      this.choosing=true;
      const {confirmed}=await confirmSensitive({title:'移除 '+discarded.length+' 件包裹？',
        content:'只从本批清单移除，相关填写也会移除。采购单与原运单不受影响。',confirmText:'移除'});
      this.choosing=false;
      if (!this.__authOk || !this.__visible || !confirmed) return;
    }
    const keep=rows.filter(r=>!discarded.includes(r));
    return this.preview(keep,'all',false,{undo:{items:rows.map(queue.draft),size:discarded.length}});
  },
  onUndo() {
    if (this.collecting() && this.data.undo) return this.preview(this.data.undo.items,'all',false,{undo:null});
  },
  onReceipt(e) {
    const item=this.findRow(e);
    if (this.collecting() && this.data.checked && item?.state==='ready') this.setData({...sheet,sheet:'receipt',item,photo:item.photo,note:item.note});
  },
  onNote(e) {
    if (this.canAct() && this.data.item && this.data.canReadNotes) this.setData({note:e.detail.value});
  },
  async onPhoto() {
    if (!this.canAct() || !this.data.item || this.data.photo) return;
    this.setData({uploading:true,issue:''});
    try {
      const [photo]=await media.pickAndUpload({count:1,scope:'internal',purpose:'acceptance_receipt'});
      if (this.__authOk && photo?.fileId) this.setData({photo});
    } catch(error) {
      if (this.__authOk && !String(error.errMsg||'').includes('cancel')) this.setData({issue:error.message||'上传失败，请重试'});
    } finally { if (this.__authOk) this.setData({uploading:false}); }
  },
  onPreviewImage() {
    if (this.data.photo?.url) wx.previewImage({urls:[this.data.photo.url],fail:()=>this.$toast('暂时无法预览图片')});
  },
  onRemovePhoto() { if (this.canAct()) this.setData({photo:null}); },
  onKeep() {
    const {item,photo,filter}=this.data;
    if (!this.canAct() || !item) return;
    const note=this.data.note.trim();
    const rows=this.data.rows.map(row=>row.key===item.key?
      {...row,note,photo,attachmentId:(photo||note)?row.id:''}:row);
    this.setData({...sheet,...queue.summarize(rows,filter),undo:null});
  },
  onReview() {
    if (!this.collecting() || !this.data.reviewVersion || this.data.blocked || !this.data.ready) return;
    wx.pageScrollTo({scrollTop:0,duration:0});
    return this.preview(this.data.rows,'all',true);
  },
  onEdit() {
    if (this.canAct() && !this.data.pending && this.data.stage==='review') {
      this.setData({stage:'collect',groups:[],error:''});
      wx.pageScrollTo({scrollTop:0,duration:0});
    }
  },
  done(result) {
    this.setData({...empty,stage:'receipt',result});
    this.warn();
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  async onConfirm() {
    const {user,stage,rows,orders,reviewVersion}=this.data;
    if (!this.canAct() || stage!=='review' || !reviewVersion || this.readPending()) return;
    this.setData({saving:true,error:''});
    try {
      const decision=await confirmSensitive({title:'确认签收 '+rows.length+' 件包裹',confirmText:'已收齐',needReason:true,
        content:'对应 '+orders+' 张采购单。请确认已收到清单中的全部包裹。设备仍需逐台验收入库。'});
      if (!decision.confirmed || !this.__visible || !this.__authOk) return;
      const items=rows.map(r=>queue.input(r,true));
      const row=pending.begin(user,'batchReceive');
      const result=await pending.submit(user,row,requestKey=>api.purchase.receiveBatch({
        items,reason:decision.reason,requestKey,reviewVersion
      }));
      if (this.__authOk) this.done(result);
    } catch(error) {
      if (!this.__authOk) return;
      const saved=this.readPending();
      if (!saved) this.setData({...queue.summarize(rows.map(queue.draft)),stage:'collect',groups:[],
        error:error.message,stale:true,checked:false,reviewVersion:''});
      this.warn();
      wx.pageScrollTo({scrollTop:0,duration:0});
    } finally { if (this.__authOk) this.setData({saving:false}); }
  },
  async onCheck() {
    const row=this.data.pending;
    if (!this.canAct() || !row || row.error) return;
    this.setData({saving:true,error:''});
    try {
      const result=await pending.check(this.data.user,row);
      if (!this.__authOk) return;
      if (result) return this.done(result);
      this.setData({...queue.summarize(this.data.rows.map(queue.draft)),pending:null,stage:'collect',groups:[],reviewVersion:'',error:'原批次未写入。请重新核对实物。',
        stale:!!this.data.rows.length,checked:false});
    } catch(error) { if (this.__authOk) this.setData({error:error.message}); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  },
  onOrder(e) {
    const id=e.currentTarget.dataset.id;
    if (this.data.result?.orders.some(row=>row.poId===id)) this.$go(ROUTES.PURCHASE_DETAIL,{id});
  },
  onNext() { if (this.canAct() && this.data.result) this.setData(empty); },
  onList() {
    const pages=getCurrentPages();
    if ('/'+pages[pages.length-2]?.route===ROUTES.PURCHASE_LIST) this.$back();
    else this.$go(ROUTES.PURCHASE_LIST);
  }
});

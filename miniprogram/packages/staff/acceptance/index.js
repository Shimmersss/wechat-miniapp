const { createPage } = require('../../../utils/page');
const { ROUTES,redirect } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { scan } = require('../../../utils/scan');
const { confirmSensitive } = require('../../../utils/confirm');
const api = require('../../../api/index');
const { access,validId } = require('../purchase/common');
const { parseLines } = require('../inbound/identity');
const batch = require('./batch');
const editor = require('./editor');
const submission = require('./submission');

createPage({
  requireStaff:true,permission:PERM.ACCEPTANCE,...editor.methods,...submission.methods,
  data:{
    ...editor.state,...submission.state,poId:'',exceptionId:'',form:null,exception:null,active:'',selected:null,lines:[],cards:[],
    total:0,passed:0,failed:0,todo:0,loading:false,busy:0,uploading:false,verifying:false,stale:false,dirty:false,error:'',issue:'',
    canAdd:false,shared:{receipt:[]},showShared:false,sharedFields:batch.receiptFields.map(x=>({...x,label:'整批收货凭证',required:false})),
    importing:false,mode:'',paste:'',pasteError:'',undo:null
  },
  onLoad(query) {
    this.rows=[]; this.templates=new Map(); this.checks=[];
    this.setData({...access(this.data.user),canInventory:this.data.user.permissions.includes(PERM.INVENTORY_VIEW),poId:query.poId||'',exceptionId:query.exceptionId||'',active:query.lineId||''});
    if (query.exceptionId) wx.setNavigationBarTitle({title:'异常复验'});
    if (!this.pendingRow()) return this.load();
  },
  onUnload() {
    this.warn(false); this.templates?.clear(); this.rows=[]; this.checks=[]; this.removed=null;
  },
  warn(active) {
    if (active===this.warning) return;
    this.warning=active;
    if (active) wx.enableAlertBeforeUnload?.({message:'本批验收尚未保存，离开后未暂存的内容会丢失。'});
    else wx.disableAlertBeforeUnload?.();
  },
  locked() {
    const d=this.data;
    return !this.__authOk || d.loading || d.submitting || d.busy>0 || d.uploading || d.verifying || d.signing || !!d.pending || !!d.result;
  },
  ready() {
    return !this.locked() && !this.data.stale && !this.data.error && !this.data.editor && !this.data.importing && !!this.data.form;
  },
  async load() {
    if (this.locked()) return;
    const {poId,exceptionId}=this.data;
    if (!validId(poId) || exceptionId && !validId(exceptionId)) return this.setData({error:'采购单或异常编号无效'});
    this.setData({loading:true,error:'',stale:false,editor:null,stage:'queue',importing:false});
    try {
      const form=await api.purchase.acceptanceForm(poId,{view:'overview',exceptionId:exceptionId||undefined});
      if (!this.__authOk) return;
      this.templates.clear();
      const exception=exceptionId?form.exceptions.find(x=>x.id===exceptionId && ['none','dispute'].includes(x.resolution)):null;
      if (exceptionId && !exception) throw Error('原异常已处理，请回到采购单核对');
      if (!exceptionId && (!form.canAccept || !form.remaining)) throw Error(form.remaining?'请先登记实际签收':'该订单没有待验收的设备');
      const active=exception?.lineId||this.data.active;
      this.setData({form,exception,...batch.summarize(form,this.rows,active)});
      this.findDraft();
      if (exception) await this.openEditor(exception.lineId,null,exception);
    } catch(error) {
      if (this.__authOk) this.setData({error:error.message||'采购单读取失败，请重试'});
    } finally { if (this.__authOk) this.setData({loading:false}); }
  },
  async onReload() {
    if (this.locked()) return;
    if (this.rows.length || this.data.editor) {
      const {confirmed}=await confirmSensitive({title:'刷新收货进度',content:'已加入本批的串码和照片保留，需重新核对每台结论。未加入的编辑内容会丢弃。',confirmText:'刷新'});
      if (!confirmed || !this.__visible || !this.__authOk) return;
      this.rows=this.rows.map(r=>({...r,result:'',checksConfirmed:false}));
      this.checks=[];
      this.setData({issue:'请按最新采购进度核对本批。超出数量的记录需移除。',undo:null});
    }
    return this.load();
  },
  updateRows(rows,checks=[],dirty=true) {
    this.rows=rows; this.checks=checks; this.removed=null;
    const next=batch.summarize(this.data.form,rows,this.data.active,checks);
    if (next.selected?.left===0 && next.lines.some(l=>l.left>0)) {
      next.selected=next.lines.find(l=>l.left>0);
      next.active=next.selected.id;
    }
    this.setData({...next,dirty,undo:null,issue:'',declaredCount:'',partialReason:'',partialConfirmed:false});
    this.warn(dirty && (rows.length>0 || !!this.data.shared.receipt.length));
  },
  async verify(rows) {
    const result=await api.purchase.verify(this.data.poId,{version:this.data.form.version,items:rows.map(batch.identifier)});
    if (result?.version!==this.data.form.version || result.list?.length!==rows.length ||
        !result.list.every((x,i)=>x?.index===i && typeof x.valid==='boolean')) throw Error('核验结果不完整，请稍后重试');
    return result.list;
  },
  onPickLine(e) {
    if (!this.ready()) return;
    const selected=this.data.lines.find(l=>l.id===e.currentTarget.dataset.id);
    if (!selected || selected.left<1) return;
    this.setData({selected,active:selected.id,canAdd:this.rows.length<100,issue:''});
  },
  onNext() {
    const next=this.data.cards.find(c=>!c.done);
    if (next) return this.onEdit({currentTarget:{dataset:{key:next.key}}});
  },
  onDismiss() { this.setData({issue:'',editorIssue:''}); },
  onRemove(e) {
    if (!this.ready()) return;
    const i=this.rows.findIndex(row=>row.key===e.currentTarget.dataset.key);
    if (i<0) return;
    const removed=this.rows[i];
    this.updateRows(this.rows.filter((_,index)=>index!==i));
    this.removed={index:i,row:removed};
    this.setData({undo:removed.modelName});
  },
  onUndo() {
    if (!this.ready() || !this.removed) return;
    const rows=this.rows.slice();
    rows.splice(this.removed.index,0,this.removed.row);
    this.updateRows(rows);
  },
  onShared() {
    if (!this.ready()) return;
    this.setData({showShared:!this.data.showShared});
  },
  onSharedChange(e) {
    if (!this.__authOk || this.data.submitting || e.detail.key!=='receipt') return;
    this.setData({'shared.receipt':e.detail.value,dirty:true});
    this.warn(!!e.detail.value.length || !!this.rows.length);
  },
  async onPaste() {
    if (!this.ready() || !this.data.canAdd) return;
    const line=this.data.form.lines.find(l=>l.id===this.data.active);
    this.setData({signing:true,issue:''});
    try {
      const form=await this.getTemplate(line.modelId);
      if (this.__authOk && this.__visible) this.setData({importing:true,mode:form.identifierMode||'imei',paste:'',pasteError:''});
    } catch(error) { if (this.__authOk) this.setData({issue:error.message}); }
    finally { if (this.__authOk) this.setData({signing:false}); }
  },
  onClosePaste() { if (!this.locked()) this.setData({importing:false,paste:'',pasteError:''}); },
  onPasteInput(e) { if (!this.locked()) this.setData({paste:e.detail.value,pasteError:''}); },
  async onAppendScan() {
    if (!this.data.importing || this.locked() || this.scanning) return;
    this.scanning=true;
    try {
      const raw=await scan();
      if (!this.data.importing || !this.__visible || !this.__authOk) return;
      const [row]=parseLines(raw,this.data.mode);
      if (/[\r\n]/.test(raw)) throw Error('请每次扫描一台设备的串码');
      const line=[row.serialNo,row.imei1,row.imei2].filter(Boolean).join(' ');
      const content=[this.data.paste.trim(),line].filter(Boolean).join('\n');
      if (content.length>10000) throw Error('串码内容过长，请分批录入');
      this.setData({paste:content,pasteError:''});
    } catch(error) {
      if (!String(error.errMsg||'').includes('cancel')) this.setData({pasteError:error.message||'未识别串码，请重新扫描'});
    } finally { this.scanning=false; }
  },
  async onImport() {
    if (!this.data.importing || this.locked() || this.scanning) return;
    const {active,selected,form,paste,mode}=this.data;
    this.setData({verifying:true,pasteError:''});
    try {
      const entries=parseLines(paste,mode);
      const limit=Math.min(100-this.rows.length,selected.left);
      if (entries.length>limit) throw Error('此明细本批还可添加 '+limit+' 台，已输入 '+entries.length+' 台');
      const line=form.lines.find(l=>l.id===active);
      const template=await this.getTemplate(line.modelId);
      const rows=this.rows.concat(entries.map(x=>batch.emptyRow(line,template,x)));
      const checks=await this.verify(rows);
      if (!this.__authOk) return;
      this.updateRows(rows,checks);
      this.setData({importing:false,paste:'',pasteError:''});
      wx.pageScrollTo({selector:'#batch-rows',duration:180});
    } catch(error) {
      if (this.__authOk) this.setData({pasteError:error.message,stale:Number(error.code)===409});
    } finally { if (this.__authOk) this.setData({verifying:false}); }
  },
  onOrder() {
    const poId=this.data.result?.poId||this.data.poId;
    const pages=getCurrentPages(),parent=pages[pages.length-2];
    if (parent?.data?.id===poId && '/'+parent.route===ROUTES.PURCHASE_DETAIL) this.$back();
    else if (validId(poId)) redirect(ROUTES.PURCHASE_DETAIL,{id:poId,tab:this.data.result?'journal':'lines'});
    else redirect(ROUTES.PURCHASE_LIST);
  },
  onUnit() {
    const units=this.data.result?.unitIds;
    if (units?.length===1 && this.data.user.permissions.includes(PERM.INVENTORY_VIEW)) this.$go(ROUTES.INVENTORY_DETAIL,{id:units[0]});
  }
});

const api = require('../../../api/index');
const { confirmSensitive } = require('../../../utils/confirm');
const pending = require('../../../utils/purchase-pending');
const { storeTime } = require('../../../utils/format');
const { fileRefs,refreshFiles } = require('../inbound/draft');
const batch = require('./batch');

const state={stage:'queue',declaredCount:'',partialConfirmed:false,partialReason:'',submitting:false,
  savedDraft:null,pending:null,result:null,
  reasons:['分箱到货','分批检查','本次少到货','其余设备待复核']};

function counts(rows) {
  const passed=rows.filter(r=>r.result==='pass');
  return {passed:passed.length,failed:rows.length-passed.length};
}
const methods={
  pendingRow() {
    try {
      const row=pending.read(this.data.user,'accept');
      this.setData({pending:row});
      return row;
    } catch(error) {
      this.setData({error:error.message});
      return true;
    }
  },
  findDraft() {
    if (this.data.exceptionId) return;
    try {
      const draft=pending.readDraft(this.data.user,this.data.poId);
      this.setData({savedDraft:draft?{at:draft.at,total:draft.rows.length,time:storeTime(draft.at,'MM-DD HH:mm'),
        changed:draft.version!==this.data.form.version}:null});
    } catch (_) { this.setData({issue:'无法读取本机草稿，请核实存储空间'}); }
  },
  async onSaveDraft() {
    if (!this.ready() || !this.rows.length || this.data.exceptionId || this.data.stale) return;
    this.setData({submitting:true,issue:''});
    try {
      const {confirmed}=await confirmSensitive({title:'保存本批草稿',content:
        '已加入本批的串码、机况、价格和凭证编号会保存在本机，仅供当前账号恢复。将替换这张采购单的原草稿。',confirmText:'保存'});
      if (!confirmed || !this.__authOk || !this.__visible) return;
      const {user,poId,active,form,shared}=this.data;
      const key=pending.draftKey(user,poId);
      if (!key) throw Error('当前身份无法保存验收草稿');
      const draft={at:Date.now(),version:form.version,rows:this.rows.map(batch.sanitize),active,receipt:fileRefs(shared.receipt)};
      wx.setStorageSync(key,draft);
      if (pending.readDraft(user,poId)?.at!==draft.at) throw Error('本机未能保存草稿');
      this.findDraft();
      this.savedAt=draft.at;
      this.setData({dirty:false});
      this.warn(false);
      this.$toast('已保存本机草稿','success');
    } catch(error) {
      if (this.__authOk) this.setData({issue:error.message||'草稿未能保存，请检查本机存储空间'});
    } finally { if (this.__authOk) this.setData({submitting:false}); }
  },
  async onRestore() {
    if (!this.ready() || this.rows.length || this.data.exceptionId) return;
    this.setData({verifying:true,issue:''});
    try {
      const draft=pending.readDraft(this.data.user,this.data.poId);
      const {form}=this.data;
      if (!draft || draft.version!==form.version || draft.at!==this.data.savedDraft?.at)
        throw Error('采购进度已变化，请先确认最新验收记录');
      const rows=draft.rows.map(item=>{
        const line=form.lines.find(l=>l.id===item.lineId);
        if (!line || item.modelId!==line.modelId) throw Error('采购明细已变化，不能直接恢复');
        // 本机数据不恢复已核对开关。通过项需重新打开检查，防止误交旧记录。
        return {...item,key:batch.nextKey(),modelName:line.modelName,checksConfirmed:false,
          result:'',previousResult:item.result||''};
      });
      const shared={receipt:draft.receipt||[]};
      const failed=await refreshFiles([shared.receipt],api.file.detail);
      if (!this.__authOk) return;
      this.setData({active:draft.active,shared,showShared:!!shared.receipt.length});
      this.updateRows(rows,[],false);
      this.savedAt=draft.at;
      this.setData({issue:failed?'部分凭证预览已失效，请重新核对':'草稿已恢复，请重新核对每台的验收结论'});
    } catch(error) { if (this.__authOk) this.setData({issue:error.message}); }
    finally { if (this.__authOk) this.setData({verifying:false}); }
  },
  async onClearDraft() {
    if (!this.ready() || !this.data.savedDraft) return;
    const {confirmed}=await confirmSensitive({title:'移除本机草稿',content:'仅移除这张采购单在本机保存的草稿，已入库记录不受影响。',confirmText:'移除'});
    if (!confirmed || !this.__authOk || !this.__visible) return;
    try {
      pending.clearDraft(this.data.user,this.data.poId,this.data.savedDraft.at);
      this.findDraft();
    } catch (_) { this.$toast('无法清除，请检查存储空间'); }
  },
  onInput(e) {
    const k=e.currentTarget.dataset.field;
    if (this.locked() || !['reviewReason','declaredCount','partialConfirmed','partialReason'].includes(k)) return;
    if (k==='reviewReason') this.warn(true);
    this.setData({[k]:e.detail.value,issue:'',editorIssue:''});
  },
  onPartialReason(e) { if (!this.locked()) this.setData({partialReason:e.currentTarget.dataset.value,issue:''}); },
  async onReview() {
    if (!this.ready() || !this.rows.length) return;
    if (this.data.todo) return this.setData({issue:'另有 '+this.data.todo+' 台还未核对，请逐台检查'});
    this.setData({verifying:true,issue:''});
    try {
      const checks=await this.verify(this.rows);
      if (!this.__authOk) return;
      this.checks=checks;
      const updated=batch.summarize(this.data.form,this.rows,this.data.active,checks);
      if (updated.todo) return this.setData({...updated,issue:'串码核验有变化，请打开标记的设备核实'});
      const groups=updated.lines.filter(l=>l.staged).map(line=>({
        ...line,...counts(this.rows.filter(item=>item.lineId===line.id))
      }));
      this.setData({...updated,groups,stage:'review',partialConfirmed:false,partialReason:'',declaredCount:''},
        ()=>wx.pageScrollTo({scrollTop:0,duration:0}));
    } catch(error) {
      if (this.__authOk) this.setData({issue:error.message,stale:Number(error.code)===409});
    } finally { if (this.__authOk) this.setData({verifying:false}); }
  },
  onBackToRows() {
    if (this.locked()) return;
    this.setData({stage:'queue',issue:''},()=>wx.pageScrollTo({scrollTop:0,duration:0}));
  },
  onSubmit() {
    if (this.locked() || this.data.stage!=='review' || !this.rows.length || this.data.todo || this.data.editor) return;
    const {form,partialReason,partialConfirmed,declaredCount,partial,total,passed,failed}=this.data;
    if (!/^\d+$/.test(declaredCount) || Number(declaredCount)!==total)
      return this.setData({issue:'实收数量与本次 '+total+' 条记录不一致'});
    if (partial && (!partialConfirmed || !partialReason.trim()))
      return this.setData({issue:'尚未收齐，请确认分批验收并说明原因'});
    const payload={version:form.version,declaredCount:total,items:this.rows.map(item=>batch.payload(item)),
      partialConfirmed:partial&&partialConfirmed,partialReason:partial?partialReason.trim():''};
    return this.send('accept',{title:'确认逐台验收',confirmText:'提交验收',
      content:'本批 '+total+' 台，入库 '+passed+' 台，异常 '+failed+' 台。异常台不进入库存，入库设备默认不公开。'},
      requestKey=>api.purchase.submitAcceptance(this.data.poId,{...payload,requestKey}));
  },
  onReinspect() {
    if (this.locked() || !this.data.exception || !this.data.editor) return;
    const {editor,fields,reviewReason,exceptionId,form}=this.data;
    const error=batch.validate(editor,form.lines.find(l=>l.id===editor.lineId),fields,true);
    if (error || !reviewReason.trim()) return this.setData({editorIssue:error||'请说明本次复验的处理情况'});
    const unit=batch.payload(editor,true);
    return this.send('reinspect',{title:'确认复验入库',content:'沿用初验所登记的设备标识和采购成本。复验通过后生成库存，保留原验收异常。',confirmText:'确认入库'},
      requestKey=>api.purchase.resolveAcceptance(exceptionId,{action:'reinspect',unit,version:form.version,reason:reviewReason.trim(),requestKey}));
  },
  async send(kind,dialog,write) {
    if (this.locked() || this.pendingRow()) return;
    const {user,poId}=this.data;
    this.setData({submitting:true,issue:'',editorIssue:''});
    try {
      const {confirmed}=await confirmSensitive(dialog);
      if (!confirmed || !this.__visible || !this.__authOk) return;
      const row=pending.begin(user,kind,poId,kind==='accept'?this.savedAt:0);
      this.warn(false);
      const result=await pending.submit(user,row,write);
      if (this.__authOk) this.finish(row,result);
    } catch(error) {
      if (!this.__authOk) return;
      const unknown=this.pendingRow();
      if (!unknown) {
        this.warn(this.data.dirty || !!this.data.editor);
        this.setData({issue:error.message,editorIssue:error.message,stale:Number(error.code)===409});
      }
    } finally { if (this.__authOk) this.setData({submitting:false}); }
  },
  finish(row,response) {
    const result=row.kind==='reinspect'?{accepted:1,rejected:0,unitIds:[response.unitId]}:response;
    this.rows=[]; this.checks=[]; this.warn(false);
    this.setData({result:{accepted:result.accepted,rejected:result.rejected,poId:response.poId,unitIds:result.unitIds},
      pending:null,editor:null,form:null,cards:[],shared:{receipt:[]},savedDraft:null,dirty:false,issue:'',editorIssue:''},()=>wx.pageScrollTo({scrollTop:0,duration:0}));
  },
  async onCheck() {
    const {pending:row,user}=this.data;
    if (!row || this.data.submitting) return;
    this.setData({submitting:true,error:'',issue:''});
    try {
      const result=await pending.check(user,row);
      if (!this.__authOk) return;
      if (result) return this.finish(row,result);
      this.setData({pending:null,submitting:false,issue:'原提交未写入，可重新核对后提交'});
      if (!this.data.form) await this.load();
      this.warn(this.data.dirty || !!this.data.editor);
    } catch(error) { if (this.__authOk) this.setData({issue:error.message}); }
    finally { if (this.__authOk) this.setData({submitting:false}); }
  }
};
module.exports={state,methods};

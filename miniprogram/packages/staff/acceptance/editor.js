const { scanImei, scanSerial } = require('../../../utils/scan');
const { CONDITION_TYPE,CONDITION_TYPE_DEVICE,NO_SERIAL_REASONS } = require('../../../constants/status');
const media = require('../../../utils/media');
const { confirmSensitive } = require('../../../utils/confirm');
const api = require('../../../api/index');
const { normalizeSerial } = require('../../../utils/validate');
const { initialValues } = require('../../../utils/template');
const { refreshFiles } = require('../inbound/draft');
const batch = require('./batch');

const state={
  editor:null,fields:[],requiredFields:[],otherFields:[],receiptFields:batch.receiptFields,conditionOptions:[],
  reasonPresets:NO_SERIAL_REASONS,channels:batch.channels,previous:false,editorIssue:'',expand:false,showNotes:false,
  editorIndex:0,step:1,conflicts:[],editorLine:null,identityCheck:null,signing:false,reviewReason:'',
  issueTypes:['外观破损','型号不符','规格不符','功能异常','电池异常']
};

async function restoreImages(row) {
  const photos=[row.publicImages,...Object.values(row.attributes).filter(Array.isArray)];
  const missing=photos.flat().filter(f=>f?.fileId && !f.url);
  return missing.length && refreshFiles([missing],api.file.detail);
}
const methods={
  async getTemplate(modelId) {
    if (!this.templates.has(modelId)) {
      const value=await api.template.modelForm(modelId);
      if (this.__authOk) this.templates.set(modelId,value);
      return value;
    }
    return this.templates.get(modelId);
  },
  onAdd() {
    if (!this.ready() || !this.data.canAdd) return;
    return this.openEditor(this.data.active);
  },
  onEdit(e) {
    if (!this.ready()) return;
    const row=this.rows.find(x=>x.key===e.currentTarget.dataset.key);
    if (row) return this.openEditor(row.lineId,row);
  },
  async openEditor(lineId,existing,exception) {
    const line=this.data.form.lines.find(l=>l.id===lineId);
    if (!line || this.data.signing || !this.__authOk) return;
    this.setData({signing:true,error:'',issue:'',editorIssue:''});
    try {
      const template=await this.getTemplate(line.modelId);
      if (!this.__authOk) return;
      const fields=batch.visibleFields(template);
      const edited=existing && batch.copy(existing);
      const row=edited||batch.emptyRow(line,template,exception||{});
      if (exception) row.result='pass';
      if (edited && template.version!==row.templateVersion) {
        row.attributes={...initialValues(fields),...line.attributes,receipt:row.attributes.receipt||[]};
        row.result=''; row.checksConfirmed=false; row.templateVersion=template.version;
        this.setData({editorIssue:'型号模板已更新，请重新核验本台参数。原始串码、照片和录入的价格保留。'});
      }
      if (existing && await restoreImages(row)) this.setData({editorIssue:'部分预览未能恢复，请核实凭证后继续'});
      if (!this.__authOk) return;
      this.original=JSON.stringify(row);
      this.lastPrice=this.rows.slice().reverse().find(x=>x.key!==row.key && x.modelId===line.modelId && x.result==='pass');
      const index=existing?this.rows.indexOf(existing):this.rows.length;
      const editorLine=this.data.lines.find(l=>l.id===lineId);
      const warning=existing?this.checks?.[index]:null;
      this.setData({
        editor:row,editorIndex:index,step:1,editorLine,fields,previous:!!this.lastPrice,identityCheck:warning||null,expand:false,
        showNotes:!!(row.customerDesc||row.peerDesc||row.internalNote),
        requiredFields:fields.filter(f=>f.required || Object.hasOwnProperty.call(line.attributes,f.key)),
        otherFields:fields.filter(f=>!f.required && !Object.hasOwnProperty.call(line.attributes,f.key)),
        conditionOptions:row.identifierMode==='imei'?CONDITION_TYPE:CONDITION_TYPE_DEVICE,reviewReason:'',
        conflicts:this.conflicts(line,row.attributes,fields)
      },()=>wx.pageScrollTo({scrollTop:0,duration:0}));
    } catch(error) {
      if (this.__authOk) this.setData(exception?{error:error.message}:{issue:error.message});
    } finally { if (this.__authOk) this.setData({signing:false}); }
  },
  conflicts(line,attributes,fields) {
    return Object.keys(line.attributes).filter(key=>line.attributes[key]!==attributes[key])
      .map(key=>(fields.find(f=>f.key===key)?.label||key)+'应为 '+line.attributes[key]);
  },
  async onCancelEditor() {
    if (this.locked() || this.data.exceptionId) return;
    if (JSON.stringify(this.data.editor)!==this.original) {
      const result=await confirmSensitive({title:'放弃本台修改',content:'其他设备的记录不受影响。',confirmText:'放弃'});
      if (!result.confirmed || !this.__authOk || !this.__visible) return;
    }
    this.closeEditor();
  },
  onEditBack() {
    if (this.locked()) return;
    this.setData({step:1,editorIssue:''},()=>wx.pageScrollTo({scrollTop:0,duration:0}));
  },
  async onContinue() {
    const row=this.data.editor;
    if (this.locked() || !row || this.data.stale) return;
    if (!row.result) return this.setData({editorIssue:'请选择通过或异常'});
    if (!row.attributes.receipt?.length) return this.setData({editorIssue:'请上传收货凭证，或选择共用凭证'});
    if (!this.data.exceptionId) {
      await this.onVerifyEditor();
      if (!this.__authOk || !this.__visible || this.data.editorIssue || !this.data.identityCheck?.valid) return;
    }
    this.setData({step:2,editorIssue:''},()=>wx.pageScrollTo({scrollTop:0,duration:0}));
  },
  closeEditor() {
    this.lastPrice=null;
    this.warn(this.data.dirty && (!!this.rows.length || !!this.data.shared.receipt.length));
    this.setData({editor:null,fields:[],requiredFields:[],otherFields:[],editorIssue:'',identityCheck:null,conflicts:[]},
      ()=>wx.pageScrollTo({scrollTop:0,duration:0}));
  },
  editing() {
    const d=this.data;
    return this.__authOk && d.editor && !d.pending && !d.result && !d.submitting && !d.verifying && !d.signing;
  },
  modify(patch) {
    this.warn(true);
    this.setData(patch);
  },
  onCode(e) {
    if (!this.editing() || this.data.exceptionId) return;
    const key=e.currentTarget.dataset.field;
    if (!['imei1','imei2','serialNo','noSerialReason','noSerial'].includes(key)) return;
    const value=e.detail.value;
    const patch={['editor.'+key]:value,identityCheck:null,editorIssue:'','editor.checksConfirmed':false};
    if (key==='noSerial') Object.assign(patch,value?{'editor.serialNo':''}:{'editor.noSerialReason':''});
    this.modify(patch);
  },
  onReasonPreset(e) {
    const value=e.currentTarget.dataset.value;
    this.onCode({currentTarget:{dataset:{field:'noSerialReason'}},detail:{value:value==='其他'?'':value}});
  },
  async onScan(e) {
    if (!this.data.editor || this.locked() || this.data.exceptionId || this.scanning) return;
    const key=e.currentTarget.dataset.field;
    const id=this.data.editor.key;
    this.scanning=true;
    try {
      const value=key==='serialNo'?await scanSerial():await scanImei();
      if (!this.__authOk || !this.__visible || id!==this.data.editor?.key) return;
      if (key!=='serialNo' && !value.valid) return this.$toast('请扫描有效的 IMEI');
      this.onCode({currentTarget:{dataset:{field:key}},detail:{value:value.serialNo||value.imei}});
      if (key==='serialNo') this.setData({'editor.noSerial':false,'editor.noSerialReason':''});
    } catch(error) {
      if (!String(error.errMsg||'').includes('cancel')) this.$toast('扫码失败，请手动输入');
    } finally { this.scanning=false; }
  },
  onEditorInput(e) {
    const field=e.currentTarget.dataset.field;
    if (!this.editing() || !['agentBase','wholesale','retail','observedModel','remark',
        'peerDesc','customerDesc','internalNote','checksConfirmed'].includes(field)) return;
    this.modify({['editor.'+field]:e.detail.value,editorIssue:''});
  },
  onResult(e) {
    if (this.locked() || this.data.exceptionId || !this.data.editor) return;
    const value=e.currentTarget.dataset.value;
    if (['pass','fail'].includes(value)) this.modify({'editor.result':value,'editor.checksConfirmed':false,editorIssue:''});
  },
  onIssueType(e) {
    if (this.locked() || !this.data.editor) return;
    const {value}=e.currentTarget.dataset;
    const prior=this.data.editor.remark.trim();
    const remark=(!prior || this.data.issueTypes.includes(prior))?value:(prior.includes(value)?prior:prior+'，'+value);
    this.modify({'editor.remark':remark.slice(0,500),editorIssue:''});
  },
  onCondition(e) {
    if (!this.locked() && this.data.editor) this.modify({'editor.condition':e.currentTarget.dataset.value,'editor.checksConfirmed':false});
  },
  onAttribute(e) {
    if (!this.editing()) return;
    const {key,value}=e.detail;
    if (key!=='receipt' && !this.data.fields.some(f=>f.key===key)) return;
    const attr={...this.data.editor.attributes,[key]:value};
    const line=this.data.form.lines.find(l=>l.id===this.data.editor.lineId);
    this.modify({['editor.attributes.'+key]:value,editorIssue:'',conflicts:this.conflicts(line,attr,this.data.fields),
      ...(key!=='receipt'?{'editor.checksConfirmed':false}:{})});
  },
  onFieldBusy(e) { this.setData({busy:Math.max(0,this.data.busy+(e.detail.busy?1:-1))}); },
  onExpand() { if (!this.locked()) this.setData({expand:!this.data.expand}); },
  onToggleNotes() { if (!this.locked()) this.setData({showNotes:!this.data.showNotes}); },
  onPreviousPrice() {
    if (this.locked() || !this.lastPrice || !this.data.editor) return;
    this.modify(Object.fromEntries(batch.channels.map(f=>['editor.'+f.key,this.lastPrice[f.key]])));
  },
  onUseReceipt() {
    if (!this.data.editor || this.locked() || !this.data.shared.receipt.length) return;
    this.modify({'editor.attributes.receipt':batch.copy(this.data.shared.receipt),editorIssue:''});
  },
  async onMedia() {
    if (this.locked() || !this.data.editor || this.data.editor.publicImages.length>=9) return;
    this.setData({uploading:true,editorIssue:''});
    try {
      const publicImages=this.data.editor.publicImages;
      const photos=await media.pickAndUpload({count:9-publicImages.length,scope:'public',purpose:'unit',allowVideo:true});
      if (this.__authOk) this.modify({'editor.publicImages':publicImages.concat(photos).slice(0,9)});
    } catch(error) {
      if (this.__authOk && !String(error.errMsg||'').includes('cancel')) this.setData({editorIssue:error.message||'实拍上传失败'});
    } finally { if (this.__authOk) this.setData({uploading:false}); }
  },
  onRemoveMedia(e) {
    if (this.locked() || !this.data.editor) return;
    const n=Number(e.currentTarget.dataset.index);
    this.modify({'editor.publicImages':this.data.editor.publicImages.filter((_,i)=>i!==n)});
  },
  onPreviewMedia(e) {
    const items=this.data.editor?.publicImages;
    if (!items?.length) return;
    const current=Number(e.currentTarget.dataset.index);
    wx.previewMedia({current,sources:items.map(f=>({url:f.url,type:f.mediaType||'image',poster:f.posterUrl||undefined}))});
  },
  async onVerifyEditor() {
    if (this.locked() || !this.data.editor || this.data.exceptionId) return;
    const error=batch.identityProblem(this.data.editor);
    if (error) return this.setData({editorIssue:error});
    return this.verifyOne(false);
  },
  onSaveEditor() {
    if (this.locked() || !this.data.editor || this.data.exceptionId) return;
    const row=this.data.editor, line=this.data.form.lines.find(l=>l.id===row.lineId);
    const error=batch.validate(row,line,this.data.fields,false);
    if (error) return this.setData({editorIssue:error});
    return this.verifyOne(true);
  },
  async verifyOne(save) {
    const index=this.data.editorIndex,row=batch.copy(this.data.editor);
    row.serialNo=normalizeSerial(row.serialNo);
    row.imei1=row.imei1.trim(); row.imei2=row.imei2.trim();
    const rows=this.rows.slice();
    rows[index]=row;
    this.setData({verifying:true,editorIssue:''});
    try {
      const checks=await this.verify(rows);
      if (!this.__authOk) return;
      const check=checks[index];
      this.setData({identityCheck:check});
      if (!check.valid && !(row.result==='fail' && check.canReject)) {
        return this.setData({step:1,editorIssue:check.message},()=>wx.pageScrollTo({scrollTop:0,duration:0}));
      }
      if (!save) return;
      this.closeEditor();
      this.updateRows(rows,checks);
    } catch(error) {
      if (this.__authOk) this.setData({editorIssue:error.message,stale:Number(error.code)===409});
    } finally { if (this.__authOk) this.setData({verifying:false}); }
  }
};
module.exports={state,methods};

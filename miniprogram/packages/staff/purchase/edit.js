const { createPage } = require('../../../utils/page');
const { ROUTES, redirect } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { today, offsetDay } = require('../../../utils/store-dates');
const { confirmSensitive } = require('../../../utils/confirm');
const pending = require('../../../utils/purchase-pending');
const api = require('../../../api/index');
const events = require('../../../utils/events');
const { access, validId, spec, carrier, CARRIERS, validTracking, parcelMethods } = require('./common');

let sequence=0;
const key=()=>'line_'+(++sequence);
const numeric=v=>/^\d{1,12}(\.\d{1,2})?$/.test(String(v));
const lineState=row=>[row.modelId,String(row.quantity),String(row.unitCost),row.attributes];
const rowView=row=>({ ...row, key:row.key||key(), spec:spec(row.attributes) });
function validateLine(row) {
  if (!row?.modelId) return '请选择型号';
  if (!/^\d+$/.test(row.quantity) || Number(row.quantity)<1 || Number(row.quantity)>1000) return '单行数量应为 1～1000 台';
  if (!numeric(row.unitCost)) return '请填写单台采购价，最多两位小数';
  return '';
}

createPage({
  requireStaff:true,permission:PERM.PURCHASE_MANAGE,...parcelMethods,
  data:{
    id:'',no:'',version:0,supplier:null,lines:[],line:null,fields:[],count:0,undo:null,
    form:{freight:'',expectedAt:'',remark:''},dates:[],carriers:CARRIERS,parcel:null,
    loading:false,saving:false,loadingModel:false,error:'',issue:'',lineError:'',blocked:false,
    plan:null,pending:null,saved:null,parcelName:'',conflict:false
  },
  async onLoad(query) {
    this.templates=new Map();
    const accessData=access(this.data.user);
    const day=today(),dates=['今天','明天','后天'].map((label,i)=>({label,value:offsetDay(day,i)}));
    this.setData({...accessData,dates,id:query.id||''});
    if (!accessData.canCreate) return this.setData({blocked:true,error:'当前账号无权选择采购供应商'});
    this.offSupplier=events.on('purchase:supplier-selected',supplier=>{
      if (this.selectionTarget() && !this.locked()) this.change({supplier,issue:''});
    });
    this.offModel=events.on('purchase:model-selected',model=>{
      if (this.selectionTarget() && !this.locked()) this.selectModel(model);
    });
    wx.setNavigationBarTitle({title:query.id?'编辑采购单':'新建采购单'});
    if (this.readPending()) return;
    await this.load(query.supplierId);
    if (!query.id && query.restockModel && can(this.data.user,PERM.INVENTORY_VIEW) && !this.locked()) {
      return this.restockModel(query.restockModel);
    }
  },
  async restockModel(modelId) {
    this.setData({loadingModel:true});
    let row;
    try {
      const levels=await api.inventory.levels({bucket:'all', modelId, pageSize:1});
      if (!this.__authOk) return;
      row=levels.list[0];
      if (!row) return this.setData({issue:'该型号已不存在，请重新选择'});
      if (!row.uncovered) return this.setData({issue:'当前现货和采购余量已覆盖最低量，未自动添加明细'});
    } catch(error) {
      if (this.__authOk) this.setData({issue:error.message});
      return;
    } finally {if (this.__authOk) this.setData({loadingModel:false});}
    if (!this.locked()) return this.openLine({ key:key(), modelId:row.id, modelName:row.name,
      attributes:{}, quantity:row.uncovered<=1000?row.uncovered:'', unitCost:'' });
  },
  onShow() {
    if (!this.data.saved && !this.data.blocked) this.readPending();
  },
  onUnload() { this.offSupplier?.(); this.offModel?.(); this.templates?.clear(); },
  selectionTarget() { const stack=getCurrentPages(); return stack[stack.length-2]===this; },
  locked() {
    const {loading,loadingModel,saving,plan,pending,saved,blocked}=this.data;
    return loading||loadingModel||saving||!!plan||!!pending||!!saved||blocked||!this.__authOk;
  },
  parcelLocked() { return this.locked()||!!this.data.line; },
  headerState() {
    const {form,parcel,supplier}=this.data;
    return JSON.stringify([form,parcel,supplier?.id]);
  },
  protect() {
    const {line,lines,pending,saved}=this.data;
    const original=line && lines.find(row=>row.key===line.key);
    const editing=line && (!original || JSON.stringify(lineState(line))!==JSON.stringify(lineState(original)));
    const dirty=editing || this.linesChanged || (this.baseline && this.headerState()!==this.baseline);
    this.$warnOnLeave(!pending && !saved && dirty?'采购单还没有保存，离开后本次录入会丢失。':'');
  },
  change(patch) {
    this.setData(patch);
    // 成本与明细只在增删或保存行时核对，编辑备注不重复序列化整张单。
    if (patch.lines) this.linesChanged=JSON.stringify(patch.lines.map(lineState))!==this.initialLines;
    this.protect();
  },
  readPending() {
    try {
      const row=pending.read(this.data.user,'create');
      this.setData({pending:row});
      this.protect();
      return row;
    } catch(error) {
      this.setData({error:error.message,blocked:true});
      return true;
    }
  },
  async load(supplierId) {
    const {id,canCost,user}=this.data;
    if (this.data.loading || this.data.saving || this.data.saved || this.data.pending) return;
    if (!access(user).canCreate) return;
    this.setData({loading:true,error:'',blocked:false,conflict:false,issue:''});
    try {
      if (id) {
        if (!validId(id) || !canCost) throw Error('无法读取该采购单的采购成本');
        const row=await api.purchase.detail(id,{view:'overview'});
        if (!this.__authOk) return;
        if (row.status!=='pending_ship') throw Error('采购单已经发货，不能再修改明细');
        if (!row.supplierId || row.freight===undefined || row.lines.some(l=>l.unitCost===undefined)) throw Error('无权限编辑采购明细');
        const lines=row.lines.map(({modelId,modelName,attributes,quantity,unitCost})=>rowView({modelId,modelName,attributes,quantity,unitCost:String(unitCost)}));
        this.setData({version:row.version,no:row.no,count:row.qty,lines,undo:null,line:null,parcel:null,plan:null,
          form:{freight:String(row.freight),expectedAt:row.expectedAt,remark:row.remark||''},
          supplier:row.supplierActive?{id:row.supplierId,name:row.supplier,version:row.supplierVersion}:null,
          issue:row.supplierActive?'':'原供应商已停用，请重新选择'});
      } else if (validId(supplierId)) {
        const {id:sourceId,name,version,active}=await api.supplier.detail(supplierId);
        if (!this.__authOk) return;
        if (!active) throw Error('供应商已停用，请选择其他供应商');
        this.setData({supplier:{id:sourceId,name,version}});
      }
      this.baseline=this.headerState();
      this.initialLines=JSON.stringify(this.data.lines.map(lineState));
      this.linesChanged=false;
      this.protect();
    } catch(error) {
      if (this.__authOk) this.setData(id?{error:error.message,blocked:true}:{issue:error.message});
    } finally { if (this.__authOk) this.setData({loading:false}); }
  },
  async onReload() {
    if (!this.data.id || this.data.saving || this.data.loading) return;
    if (!this.data.blocked) {
      const decision=await confirmSensitive({title:'重新读取采购单',content:'将用最新版本替换当前未保存的修改。',confirmText:'重新读取'});
      if (!decision.confirmed || !this.__authOk || !this.__visible) return;
    }
    return this.load();
  },
  onInput(e) {
    const field=e.currentTarget.dataset.field;
    if (!this.locked() && ['freight','expectedAt','remark'].includes(field)) this.change({['form.'+field]:e.detail.value,issue:''});
  },
  onDate(e) {
    if (!this.locked()) this.change({'form.expectedAt':e.currentTarget.dataset.value,issue:''});
  },
  onParcel(e) { if (!this.parcelLocked()) this.change({parcel:e.detail.value?{carrier:'SF',trackingNo:''}:null,issue:''}); },
  onChooseSupplier() {
    if (!this.locked()) this.$go(ROUTES.SUPPLIERS,{select:'1',selected:this.data.supplier?.id});
  },
  onAddLine() {
    if (this.locked() || (!this.data.line && this.data.lines.length>=100)) return;
    this.$go(ROUTES.TEMPLATES,{select:'1',from:'purchase'});
  },
  async selectModel(model) {
    if (!model?.id || this.locked()) return;
    const current=this.data.line;
    if (current?.modelId===model.id) return;
    return this.openLine({ key:current?.key||key(),modelId:model.id,modelName:model.name,
      attributes:{},quantity:current?.quantity||1,unitCost:'' });
  },
  async openLine(row) {
    if (this.locked()) return;
    this.change({loadingModel:true,issue:'',lineError:''});
    try {
      if (!this.templates.has(row.modelId)) {
        const form=await api.template.modelForm(row.modelId);
        if (!this.__authOk) return;
        this.templates.set(row.modelId,{name:form.modelName,fields:form.fields
          .filter(f=>['storage','ram','version','color'].includes(f.key) && ['select','number','text'].includes(f.type))
          .map(f=>({...f,required:false}))});
      }
      const {name,fields}=this.templates.get(row.modelId);
      const line={...row,modelName:name||row.modelName,attributes:{...row.attributes},quantity:String(row.quantity)};
      this.change({line,fields,editing:this.data.lines.some(x=>x.key===row.key)});
    } catch(error) {
      if (this.__authOk) this.change(this.data.line?{lineError:error.message}:{issue:error.message});
    } finally { if (this.__authOk) this.change({loadingModel:false}); }
  },
  onEditLine(e) {
    const row=this.data.lines.find(l=>l.key===e.currentTarget.dataset.key);
    if (row) return this.openLine(row);
  },
  onCopyLine(e) {
    if (this.data.lines.length>=100) return;
    const row=this.data.lines.find(l=>l.key===e.currentTarget.dataset.key);
    if (row) return this.openLine({...row,key:key()});
  },
  onRemoveLine(e) {
    if (this.locked() || this.data.line) return;
    const {lines}=this.data;
    const index=lines.findIndex(l=>l.key===e.currentTarget.dataset.key);
    if (index<0) return;
    this.updateLines(lines.filter((_,i)=>i!==index),{row:lines[index],index});
  },
  onUndo() {
    const {lines,undo}=this.data;
    if (this.locked() || !undo || lines.length>=100) return;
    const next=lines.slice();
    next.splice(undo.index,0,undo.row);
    this.updateLines(next);
  },
  updateLines(lines,undo=null) {
    this.change({lines,count:lines.reduce((n,r)=>n+Number(r.quantity),0),undo,line:null,fields:[],issue:'',lineError:''});
  },
  async onLineClose() {
    if (this.locked() || this.discarding || !this.data.line) return;
    const {line,lines}=this.data;
    const original=lines.find(row=>row.key===line.key);
    if (original?JSON.stringify(lineState(line))!==JSON.stringify(lineState(original))
        :line.unitCost!=='' || Number(line.quantity)!==1 || Object.keys(line.attributes).length) {
      this.discarding=true;
      const {confirmed}=await confirmSensitive({title:'放弃这行修改？',content:'其余采购明细会保留。',confirmText:'放弃'});
      this.discarding=false;
      if (!confirmed || !this.__visible || this.locked() || this.data.line?.key!==line.key) return;
    }
    this.change({line:null,fields:[],lineError:''});
  },
  onLineInput(e) {
    const name=e.currentTarget.dataset.field;
    if (this.locked() || !this.data.line || !['quantity','unitCost'].includes(name)) return;
    this.change({['line.'+name]:e.detail.value,lineError:''});
  },
  onSpec(e) {
    if (!this.data.line || this.locked() || !this.data.fields.some(f=>f.key===e.detail.key)) return;
    const attributes={...this.data.line.attributes};
    if (e.detail.value==='' || e.detail.value==null) delete attributes[e.detail.key]; else attributes[e.detail.key]=e.detail.value;
    this.change({'line.attributes':attributes,lineError:''});
  },
  onClearSpecs() { if (this.data.line && !this.locked()) this.change({'line.attributes':{}}); },
  onStep(e) {
    if (this.locked() || !this.data.line) return;
    const n=Number(this.data.line.quantity)||0;
    this.change({'line.quantity':String(Math.max(1,Math.min(1000,n+Number(e.currentTarget.dataset.delta)))),lineError:''});
  },
  onKeepLine() {
    const {line}=this.data;
    if (this.locked() || !line) return;
    const error=validateLine(line);
    if (error) return this.change({lineError:error});
    const lines=this.data.lines.slice();
    const index=lines.findIndex(l=>l.key===line.key);
    const value=rowView({...line,quantity:Number(line.quantity)});
    if (index<0) lines.push(value); else lines[index]=value;
    if (lines.length>100 || lines.reduce((s,row)=>s+row.quantity,0)>10000)
      return this.change({lineError:'一张采购单最多 100 行、10000 台'});
    this.updateLines(lines);
  },
  payload() {
    const {form,lines,version,supplier,parcel,canReadNotes}=this.data;
    if (!supplier?.id) throw Error('请选择供应商');
    if (!form.expectedAt) throw Error('请选择预计到货日期');
    if (!lines.length) throw Error('请添加采购明细');
    if (form.freight && !numeric(form.freight)) throw Error('运费最多两位小数');
    if (parcel && !validTracking(parcel.trackingNo)) throw Error('运单号需为 8～40 位字母或数字');
    return { supplierId:supplier.id,supplierVersion:supplier.version,expectedAt:form.expectedAt,
      freight:form.freight||'0',...(canReadNotes?{remark:form.remark.trim()}:{}),...(version?{version}:{}),
      ...(parcel?{shipment:{...parcel}}:{}),
      lines:lines.map(({modelId,quantity,unitCost,attributes})=>({modelId,quantity,unitCost,attributes})) };
  },
  async onPreview() {
    if (this.locked() || this.data.line || this.readPending()) return;
    this.setData({saving:true,issue:''});
    try {
      const payload=this.payload();
      const plan=await api.purchase.preview(payload);
      if (!this.__authOk || !this.__visible) return;
      this.previewPayload=payload;
      this.setData({plan:{...plan,lines:plan.lines.map(rowView)},parcelName:payload.shipment?carrier(payload.shipment.carrier):''});
      wx.pageScrollTo({scrollTop:0,duration:0});
    } catch(error) {
      if (this.__authOk) this.setData({issue:error.message});
    } finally { if (this.__authOk) this.setData({saving:false}); }
  },
  onReturn() { if (!this.data.saving && !this.data.pending) this.setData({plan:null,issue:''}); },
  async onSubmit() {
    const {user,id,plan}=this.data;
    if (!plan || this.data.saved || this.data.saving || this.readPending() || !this.previewPayload) return;
    this.setData({saving:true,issue:''});
    try {
      const row=pending.begin(user,id?'update':'create',id);
      const result=await pending.submit(user,row,requestKey=>{
        const payload={...this.previewPayload,requestKey};
        return id?api.purchase.update(id,payload):api.purchase.create(payload);
      });
      if (this.__authOk) this.savedResult(result);
    } catch(error) {
      if (this.__authOk) {
        const unknown=this.readPending();
        this.setData({issue:unknown?'':error.message,conflict:!unknown && !!id && error.code===409,plan:null});
      }
    } finally { if (this.__authOk) this.setData({saving:false}); }
  },
  async onCheck() {
    const {pending:row,user}=this.data;
    if (this.data.saving || !row) return;
    this.setData({saving:true,issue:''});
    try {
      const result=await pending.check(user,row);
      if (!this.__authOk) return;
      this.setData({pending:null});
      if (result) this.savedResult(result);
      else {
        this.setData({saving:false,plan:null});
        if (this.data.id && !this.data.version) await this.load();
        this.change({issue:'原提交未写入，可核对后重新保存'});
      }
    } catch(error) { if (this.__authOk) this.setData({issue:error.message}); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  },
  savedResult(result) {
    this.setData({saved:{id:result.id,no:result.no,qty:result.qty,amount:result.amount},pending:null,issue:'',plan:null});
    this.previewPayload=null;
    this.$warnOnLeave();
    wx.pageScrollTo({scrollTop:0,duration:0});
  },
  onOpenSaved() {
    if (!this.data.saved) return;
    const pages=getCurrentPages();
    const prior=pages[pages.length-2];
    if (prior?.data?.id===this.data.saved.id && '/'+prior.route===ROUTES.PURCHASE_DETAIL) return this.$back();
    redirect(ROUTES.PURCHASE_DETAIL,{id:this.data.saved.id});
  },
  onList() { redirect(ROUTES.PURCHASE_LIST); }
});

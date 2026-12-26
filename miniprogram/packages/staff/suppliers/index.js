const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { storeTime } = require('../../../utils/format');
const { confirmSensitive } = require('../../../utils/confirm');
const events = require('../../../utils/events');
const { paged } = require('../purchase/paged');
const { access, validId } = require('../purchase/common');
const base = paged();
const tabs = [{key:'all',label:'全部'},{key:'active',label:'合作中'},{key:'inactive',label:'已停用'}];
const empty = { name:'', contact:'', phone:'', settle:'', note:'', active:true };

function display(row) {
  const letter=Array.from(row.name.trim())[0]||'';
  const last=row.lastOrder||row.summary?.lastOrder;
  return { ...row,letter,hue:letter.charCodeAt(0)%4,last:last?storeTime(last,'YYYY-MM-DD'):'',
    dialable:/^\+?[\d ()-]{6,30}$/.test(row.phone||'') };
}
createPage({
  requireStaff:true,permission:PERM.SUPPLIER_VIEW,...base,
  data:{ ...base.data,tabs,selecting:false,filter:'all',profile:null,editor:null,issue:'',showPhone:false,
    settles:['现结','周结','月结','款到发货'], highlighted:'', requesting:'' },
  onLoad(query) {
    const selecting=query.select==='1';
    if (selecting) wx.setNavigationBarTitle({title:'选择供应商'});
    this.setData({...access(this.data.user),selecting,filter:selecting?'active':'all',highlighted:query.selected||''});
    if (!selecting && validId(query.id)) this.first=query.id;
  },
  onResume() {
    if (this.first) {
      const id=this.first;
      this.first=null;
      this.load(true).then(()=>{ if(this.__authOk && this.__visible && this.idle()) this.open(id); });
      return true;
    } else if (this.data.profile && !this.data.editor && !this.data.saving) this.open(this.data.profile.id);
  },
  fetchPage(options) {
    return api.supplier.list({...options,active:this.data.filter==='all'?undefined:this.data.filter==='active'});
  },
  display,
  onFilter(e) {
    const filter=e.currentTarget.dataset.key;
    if (!this.data.selecting && tabs.some(tab=>tab.key===filter)) return this.refresh({filter});
  },
  onSelect(e) {
    const supplier=this.data.list.find(s=>s.id===e.currentTarget.dataset.id);
    if (!supplier || !this.idle() || this.data.requesting) return;
    if (!this.data.selecting) return this.open(supplier.id);
    this.select(supplier);
  },
  select(supplier) {
    if (!supplier.active) return this.$toast('该供应商已停用');
    events.emit('purchase:supplier-selected',{id:supplier.id,name:supplier.name,version:supplier.version});
    this.$back();
  },
  async open(id) {
    if (this.data.saving || this.data.editor || !validId(id)) return;
    const rev=this.profileRev=(this.profileRev||0)+1;
    this.setData({requesting:id,issue:''});
    try {
      const result=await api.supplier.detail(id);
      if (this.__authOk && this.__visible && rev===this.profileRev) this.setData({profile:display(result),showPhone:false});
    } catch(error) {
      if (this.__authOk && rev===this.profileRev) {
        this.setData({profile:null,error:error.message});
        if (error.code===404) await this.load();
      }
    } finally { if (this.__authOk && rev===this.profileRev) this.setData({requesting:''}); }
  },
  onAdd() { if (this.idle() && this.data.canCreate && !this.data.requesting) this.setData({editor:{...empty},issue:''}); },
  onEdit() {
    const row=this.data.profile;
    if (!row || !this.data.canCreate || this.data.saving || this.data.requesting) return;
    const editor={id:row.id,version:row.version};
    for (const key of Object.keys(empty)) editor[key]=row[key]??empty[key];
    this.setData({editor,issue:''});
  },
  onEditorInput(e) {
    const field=e.currentTarget.dataset.field;
    if (!this.data.saving && this.data.editor && Object.keys(empty).includes(field))
      this.setData({['editor.'+field]:e.detail.value,issue:''});
  },
  onSettle(e) {
    if (this.data.saving || !this.data.editor) return;
    const value=e.currentTarget.dataset.value;
    this.setData({'editor.settle':this.data.editor.settle===value?'':value});
  },
  onClose() {
    if (this.data.saving) return;
    this.profileRev=(this.profileRev||0)+1;
    if (this.data.editor && this.data.profile) this.setData({editor:null,issue:'',requesting:''});
    else this.setData({profile:null,editor:null,issue:'',showPhone:false,requesting:''});
  },
  onShowPhone() { if (!this.data.saving) this.setData({showPhone:!this.data.showPhone}); },
  onDial() {
    const profile=this.data.profile;
    if (!profile?.dialable || !this.data.showPhone) return;
    wx.makePhoneCall({phoneNumber:profile.phone.replace(/[ ()-]/g,''),
      fail:err=>{ if (!String(err.errMsg||'').includes('cancel')) this.$toast('无法发起通话，请手动拨号'); }});
  },
  async onSave() {
    const {editor,user,selecting,profile}=this.data;
    if (this.data.saving || !editor || !this.data.canCreate) return;
    const payload={active:editor.active};
    for (const key of ['name','contact','phone','settle','note']) payload[key]=(editor[key]||'').trim();
    if (!payload.name) return this.setData({issue:'请填写供应商名称'});
    if (selecting && !payload.active) return this.setData({issue:'选择采购供应商时需要启用合作'});
    if (!this.data.canReadNotes) delete payload.note;
    this.setData({saving:true,issue:''});
    try {
      if (!payload.active && profile?.active) {
        const decision=await confirmSensitive({title:'停用供应商',content:'新采购和入库将无法再选择该供应商。已有单据仍可验收。',confirmText:'停用'});
        if (!decision.confirmed || !this.__visible || !this.__authOk) return;
      }
      const saved=editor.id ? await api.supplier.update(editor.id,{...payload,version:editor.version}) : await api.supplier.create(payload);
      if (!this.__authOk || this.data.user.id!==user.id) return;
      this.setData({editor:null,profile:selecting?null:display(saved),showPhone:false});
      if (selecting) return this.select(saved);
      await this.load(true);
      this.$toast('已保存','success');
    } catch(error) {
      if (this.__authOk) this.setData({issue:error.code===409?'资料已变更或名称重复，关闭后请重新核对':error.message || '未收到保存结果，请先核对供应商列表'});
    } finally { if (this.__authOk) this.setData({saving:false}); }
  },
  async onDelete() {
    const {profile,boss,canCreate,saving}=this.data;
    if (!boss || !profile || !canCreate || saving || this.data.editor) return;
    this.setData({saving:true,issue:''});
    try {
      const {confirmed,reason}=await confirmSensitive({title:'确认删除供应商',needReason:true,confirmText:'删除',
        content:'将“'+profile.name+'”从名录移除。历史采购与库存保留供应商名称，不能在名录中恢复。'});
      if (!confirmed || !this.__authOk || !this.__visible) return;
      await api.supplier.remove(profile.id,{reason,version:profile.version});
      if (!this.__authOk) return;
      this.setData({profile:null,showPhone:false});
      await this.load();
      this.$toast('已删除供应商');
    } catch(error) { if (this.__authOk) this.setData({issue:error.message}); }
    finally { if (this.__authOk) this.setData({saving:false}); }
  },
  onOrders() {
    if (this.data.profile && this.data.canOrders && !this.data.saving)
      this.$go(ROUTES.PURCHASE_LIST,{supplierId:this.data.profile.id});
  },
  onOrder() {
    if (this.data.profile?.active && this.data.canCreate && !this.data.saving)
      this.$go(ROUTES.PURCHASE_EDIT,{supplierId:this.data.profile.id});
  }
});

const { createPage } = require('../../../utils/page');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { confirmSensitive } = require('../../../utils/confirm');
const api = require('../../../api/index');
const { initial, common, moveTop } = require('./common');
const { copy, defaults, flip, merge, render } = require('./permissions');

const tabs=[{ key:'operations',label:'操作权限' },{ key:'fields',label:'敏感字段' },{ key:'compare',label:'对照岗位' }];
createPage({
  requireStaff:true,permission:PERM.STAFF_MANAGE,
  data:{
    ...initial(), roles:[], active:'', role:null, canAudit:false, draft:null, changed:0, tabs, tab:'operations',
    visible:[], compareIndex:0, references:[], keyword:'', differences:0, info:''
  },
  ...common,
  onLoad(query={}) {
    this.rev=0;
    this.setData({ active:query.role || '', canAudit:can(this.data.user,PERM.AUDIT_VIEW) });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
    if (this.unwritten) { this.unwritten=null; return this.afterAbsent(); }
    if (!this.data.saving && !this.data.pending && !this.data.review) return this.refresh();
  },
  onPullDownRefresh() {
    if (!this.idle() || this.data.review) return wx.stopPullDownRefresh();
    return this.refresh().finally(()=>wx.stopPullDownRefresh());
  },
  async refresh() {
    const rev=this.invalidate();
    const { role:old, draft:previous, active, changed, compareIndex, references }=this.data;
    this.setData({ loading:true, busy:true, error:'', info:'' });
    try {
      const response=await api.staff.matrix();
      if (!this.alive() || rev!==this.rev) return;
      this.matrix=response.list;
      const role=this.matrix.find(r=>r.key===active) || this.matrix.find(r=>r.editable) || this.matrix[0];
      const carry=role.editable && old?.key===role.key && changed && previous;
      const draft=carry ? merge(old,previous,role) : copy(role);
      const roles=response.list.map(({key,label,staffCount})=>({key,label,staffCount}));
      this.setData({ roles, stale:false, canEdit:response.canEdit, loading:false, busy:false });
      this.select(role,draft,references[compareIndex]?.key);
      if (carry && role.version!==old.version)
        this.setData({ info:this.data.changed?'已合并其他人的修改，保留你改过的开关。请重新核对。':'你的改动已包含在最新版本中。' });
    } catch (err) {
      if (this.alive() && rev===this.rev) this.setData({loading:false,busy:false,error:err.message || '读取角色失败',stale:true});
    }
  },
  select(role,draft,compared) {
    const references=[defaults(role.key),...this.matrix.filter(r=>r.key!==role.key)].map(({key,label})=>({key,label}));
    const compareIndex=Math.max(0,references.findIndex(r=>r.key===compared));
    this.setData({ role, active:role.key, activeTab:'role-'+role.key, references, compareIndex, keyword:'', error:'' });
    this.update(draft);
  },
  update(draft=this.data.draft) {
    const { role, references, compareIndex, tab, keyword }=this.data;
    const key=references[compareIndex]?.key;
    const reference=this.matrix.find(r=>r.key===key) || defaults(role.key);
    const state=render(role,draft,reference,tab,keyword);
    this.setData(state);
    this.protect(!!state.changed);
  },
  onRole(e) {
    const { key }=e.currentTarget.dataset;
    if (!this.idle() || this.data.stale || this.data.active===key) return;
    if (this.data.changed) return this.$toast('请先保存或撤销当前改动');
    const role=this.matrix.find(r=>r.key===key);
    if (!role) return;
    this.setData({info:''});
    this.select(role,copy(role));
    moveTop();
  },
  onTab(e) {
    if (!this.idle()) return;
    this.setData({tab:e.currentTarget.dataset.key,keyword:''});
    this.update();
    moveTop();
  },
  onCompare(e) {
    if (!this.idle()) return;
    this.setData({compareIndex:Number(e.detail.value)});
    this.update();
  },
  onFind(e) {
    this.setData({keyword:e.detail.value});
    this.update();
  },
  onClear() { this.setData({keyword:''}); this.update(); },
  onToggle(e) {
    const { role,review,stale,draft }=this.data;
    if (!this.idle() || !role?.editable || review || stale) return;
    const { key, field }=e.currentTarget.dataset;
    this.setData({error:''});
    const value=typeof e.detail?.value==='boolean' ? e.detail.value : undefined;
    this.update(flip(draft,field===true || field==='true',key,value));
  },
  async onReset() {
    if (!this.idle() || !this.data.changed) return;
    const rev=this.rev;
    this.setData({busy:true});
    const {confirmed}=await confirmSensitive({title:'撤销本次修改',content:'撤销 '+this.data.role.label+' 的 '+this.data.changed+' 项改动。',confirmText:'撤销'});
    if (!this.alive() || rev!==this.rev) return;
    this.setData({busy:false});
    if (confirmed) {
      this.update(copy(this.data.role));
      this.setData({info:'',error:''});
      if (this.data.stale) return this.refresh();
    }
  },
  onPreview() {
    const { role,draft,changed }=this.data;
    if (role?.editable && changed) return this.preview({operation:'role',roleKey:role.key,version:role.version,...copy(draft)});
  },
  onMembers() {
    if (this.data.changed) return this.$toast('请先保存或撤销改动');
    if (this.idle()) this.$go(ROUTES.STAFF,{role:this.data.active});
  },
  onAudit() {
    if (this.data.canAudit && this.idle()) this.$go(ROUTES.AUDIT,{objectId:this.data.active});
  },
  afterReceipt(result) {
    this.setData({active:result.roleKey,changed:0,draft:null,role:null,info:'',keyword:''});
    moveTop();
    if (result.operation!=='role' && result.id) this.$go(ROUTES.STAFF,{id:result.id});
    else return this.refresh();
  }
});

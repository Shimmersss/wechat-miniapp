const { createPage } = require('../../../utils/page');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { can } = require('../../../utils/permission');
const { storeTime } = require('../../../utils/format');
const api = require('../../../api/index');
const { initial, common, summary, accents, moveTop } = require('./common');
const { editor, clean } = require('./editor');

const filters = [
  { key:'active',label:'在职' }, { key:'unbound',label:'待绑定' }, { key:'disabled',label:'停用' }, { key:'all',label:'全部' }
];
const size=20;
const all={ key:'',label:'所有岗位' };
function card(item) {
  const active=item.status==='active';
  const suffix=item.id.slice(-6).toUpperCase();
  return { ...item, active, suffix, monogram:Array.from(item.name)[0], tone:accents[item.roleKey],
    login:item.lastLoginAt ? storeTime(item.lastLoginAt,'MM-DD HH:mm') : '',
    badge:!active?'停用':item.wechatBound?'已绑定':'待绑定',
    badgeClass:!active?'quiet':item.wechatBound?'':'waiting' };
}
function detail(item) {
  const row=card(item);
  const actions=[];
  if (item.canManage) {
    if (!row.wechatBound && row.active) actions.push({key:'bind',label:'绑定微信',primary:true});
    actions.push({key:'edit',label:'编辑资料',primary:row.wechatBound || !row.active});
    if (!row.isSelf) {
      if (row.wechatBound && row.activeSessions) actions.push({key:'logout',label:'结束所有员工会话'});
      if (row.wechatBound) actions.push({key:'unbind',label:'解除微信绑定'});
      actions.push(row.active?{key:'disable',label:'停用员工',danger:true}:{key:'enable',label:'恢复在职'});
    }
  }
  return { ...summary(row), actions, buttons:actions.filter(a=>['bind','edit','enable'].includes(a.key)),
    management:actions.filter(a=>!['bind','edit','enable'].includes(a.key)),
    hired:storeTime(item.createdAt,'YYYY-MM-DD'), last:item.lastLoginAt?storeTime(item.lastLoginAt):'' };
}
createPage({
  requireStaff:true, permission:PERM.STAFF_MANAGE,
  data:{
    ...initial(), ...clean(), filters, jobs:[], roleOptions:[all], filterIndex:0, roleKey:'', list:[], member:null,
    search:'', bucket:'active', counts:null, page:0, total:null, more:false, phone:'', finding:false, canAudit:false
  },
  ...common,...editor,
  onLoad(query={}) {
    this.rev=0;
    this.focusId=query.id || '';
    this.setData({ roleKey:query.role || '', canAudit:can(this.data.user,PERM.AUDIT_VIEW) });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
    if (this.unwritten) { this.unwritten=null; return this.afterAbsent(); }
    if (!this.data.saving && !this.data.editor && !this.data.pending) return this.refresh();
  },
  async onPullDownRefresh() {
    try {
      if (!this.idle() || this.data.editor) return;
      await this.refresh();
    } finally { wx.stopPullDownRefresh(); }
  },
  onReachBottom() {
    if (!this.focusId && !this.data.editor && !this.data.loading && !this.data.finding && this.data.more && !this.data.error)
      return this.loadList(false);
  },
  hideContact() {
    clearTimeout(this.phoneTimer);
    this.setData({ phone:'' });
  },
  async refresh() {
    if (this.data.editor && !this.data.stale) return;
    const rev=this.invalidate();
    this.protect(false);
    this.setData({ loading:true, finding:false, error:'', ...clean(), stale:false });
    try {
      const result=await api.staff.matrix();
      if (!this.alive() || rev!==this.rev) return;
      const roles=result.list.map(summary);
      const options=[all,...roles.map(({key,label})=>({key,label}))];
      const index=Math.max(0,options.findIndex(r=>r.key===this.data.roleKey));
      this.setData({ jobs:roles.filter(r=>result.canEdit || r.key!=='boss'), roleOptions:options, filterIndex:index,
        roleKey:options[index].key, canEdit:result.canEdit });
      if (this.focusId) return this.open(this.focusId);
      return this.loadList();
    } catch(err) {
      if (this.alive() && rev===this.rev)
        this.setData({ error:err.message || '暂时无法读取岗位', loading:false, member:null, list:[], counts:null, jobs:[] });
    }
  },
  async loadList(reset=true) {
    const rev=this.invalidate();
    const { page:prior, search, roleKey, bucket }=this.data;
    const page=reset?1:prior+1;
    const pageSize=reset?size*Math.max(1,Math.min(2,prior)):size;
    this.setData({ loading:true, error:'', finding:false });
    try {
      const result=await api.staff.directory({page,pageSize,bucket,keyword:search.trim(),roleKey});
      if (!this.alive() || this.rev!==rev) return;
      const base=reset?[]:this.data.list, ids=new Set(base.map(i=>i.id));
      const rows=result.list.filter(item=>!ids.has(item.id)).map(card);
      const patch=reset ? {list:rows}:{};
      if (!reset) rows.forEach((v,i)=>{patch['list['+(base.length+i)+']']=v;});
      this.setData({ ...patch, page:reset?Math.ceil(rows.length/size):page, total:result.total, more:page*pageSize<result.total,
        counts:result.counts, loading:false });
    } catch(err) {
      if (this.alive() && this.rev===rev)
        this.setData({ error:err.message || '名册读取失败', loading:false, ...(reset?{list:[],counts:null}:{}) });
    }
  },
  reset(patch) {
    if (!this.alive() || this.data.saving) return;
    this.setData({ page:0, list:[], total:null, more:false, ...patch });
    moveTop();
    return this.data.jobs.length ? this.loadList() : this.refresh();
  },
  onFilter(e) {
    const bucket=e.currentTarget.dataset.key;
    if (bucket!==this.data.bucket) return this.reset({bucket});
  },
  onJob(e) {
    const filterIndex=Number(e.detail.value);
    return this.reset({ filterIndex, roleKey:this.data.roleOptions[filterIndex].key, counts:null });
  },
  onKeyword(e) {
    this.invalidate();
    this.setData({ search:e.detail.value, loading:false, finding:true, counts:null });
    this.timer=setTimeout(()=>this.onSearch(),280);
  },
  onSearch() { return this.reset({counts:null}); },
  onClear() { return this.reset({search:'',counts:null}); },
  onReset() { return this.reset({ search:'', counts:null, bucket:'active', filterIndex:0, roleKey:'' }); },
  onOpen(e) { if (this.idle() && !this.data.finding) return this.open(e.currentTarget.dataset.id); },
  async open(id) {
    const rev=this.invalidate();
    this.focusId=id;
    this.hideContact();
    this.setData({ member:null, reading:true, error:'', loading:true });
    moveTop();
    try {
      const result=await api.staff.profile(id);
      if (!this.alive() || this.rev!==rev) return;
      this.setData({ member:detail(result), loading:false, reading:false });
    } catch(err) {
      if (this.alive() && this.rev===rev) this.setData({ error:err.message || '暂时无法读取档案', loading:false });
    }
  },
  onBack() {
    if (!this.idle()) return;
    this.hideContact();
    this.focusId='';
    this.setData({ member:null, reading:false });
    moveTop();
    return this.refresh();
  },
  onAudit() {
    if (this.data.canAudit && this.idle()) this.$go(ROUTES.AUDIT, this.data.member ? {objectId:this.data.member.id} : {});
  },
  onRoles(e) {
    if (this.idle()) this.$go(ROUTES.STAFF_ROLES,{role:e.currentTarget.dataset.role || this.data.roleKey});
  },
  async onContact(e) {
    if (!this.idle() || !this.data.member?.phoneTail) return;
    const call=e.currentTarget.dataset.key==='call';
    if (this.data.phone && !call) return this.hideContact();
    const rev=this.rev;
    this.setData({ busy:true });
    try {
      const {phone}=await api.staff.contact(this.data.member.id);
      if (!this.alive() || rev!==this.rev) return;
      if (call) wx.makePhoneCall({phoneNumber:phone,fail:err=>{
        if (this.alive() && !String(err?.errMsg).includes('cancel')) this.$toast('暂时无法拨打');
      }});
      else {
        this.setData({phone});
        this.phoneTimer=setTimeout(()=>{ if (this.alive()) this.hideContact(); },30000);
      }
    } catch(err) { if (this.alive() && rev===this.rev) this.$toast(err.message || '无法读取号码'); }
    finally { if (this.alive() && rev===this.rev) this.setData({busy:false}); }
  },
  afterReceipt(row) {
    this.focusId=row.id || '';
    this.setData({ ...clean(), member:null, page:0, list:[], counts:null, error:'' });
    moveTop();
    return this.refresh();
  }
});

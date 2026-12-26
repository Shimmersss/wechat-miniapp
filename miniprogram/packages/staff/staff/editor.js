const { isPhone } = require('../../../utils/validate');
const { confirmSensitive } = require('../../../utils/confirm');
const pending = require('../../../utils/staff-pending');
const { moveTop } = require('./common');

const handoff = [
  { id:'keep',label:'保留原分派，稍后跟进' },
  { id:'unassign',label:'转为待分派' }
];
const changeModes = ['edit','disable','unbind'];
const hasJobs = (mode,member,next) => !!member?.repairs && changeModes.includes(mode) &&
  (mode!=='edit' || member.roleKey!==next);
const chooseRole = (matrix,roleKey) => matrix.find(x=>x.key===roleKey);
const clean = () => ({ editor:null, roleIndex:0, assignmentIndex:0, assignments:[], assigned:false, selectedRole:null, edited:false });
function prepare(data) {
  const { editor:ed, member, selectedRole, assignments, assignmentIndex, assigned } = data;
  const operation=ed.mode;
  const out={ operation };
  if (operation!=='create') Object.assign(out,{ staffId:member.id,version:member.version });
  if (['create','edit'].includes(operation)) {
    const name=ed.name.trim();
    if (!name) throw Error('请填写员工姓名');
    if (!selectedRole || !data.jobs.some(r=>r.key===selectedRole.key)) throw Error('请选择岗位');
    out.name=name;
    out.roleKey=selectedRole.key;
    if (ed.phoneMode==='set') {
      const phone=ed.phone.trim();
      if (phone && !isPhone(phone) || !phone && operation==='edit') throw Error('请填写 11 位手机号');
      if (phone) out.phone=phone;
    } else if (ed.phoneMode==='remove') out.phone='';
  }
  if (operation==='bind' || operation==='create' && ed.withBinding) {
    if (!pending.isId(ed.userId.trim())) throw Error('请粘贴员工登录页的完整绑定编号');
    out.userId=ed.userId.trim().toLowerCase();
  }
  if (assigned && member?.canTransfer) out.handoff=assignments[assignmentIndex].id;
  return out;
}

const editor = {
  onCreate() { return this.start('create'); },
  onAction(e) { return this.start(e.currentTarget.dataset.key); },
  start(mode) {
    if (!this.idle() || this.data.editor || this.data.loading) return;
    const { member, jobs } = this.data;
    if (mode!=='create' && !member?.actions.some(a=>a.key===mode)) return;
    const roleKey=mode==='create' ? 'sales' : member.roleKey;
    const roleIndex=jobs.findIndex(r=>r.key===roleKey);
    if (roleIndex<0) return this.$toast('当前岗位不可用，请重新读取');
    const selectedRole=chooseRole(jobs,roleKey);
    const ed={ mode, name:member?.name || '', phone:'', userId:'', withBinding:mode==='bind',
      phoneMode:mode==='create'?'set':'keep', canChangeRole:!member?.isSelf };
    const assignments=handoff.concat((member?.replacements || []).map(r=>({ id:r.id,
      label:r.name+' · '+(r.tail?'手机尾号 '+r.tail:'工号 '+r.id.slice(-6).toUpperCase())+' · 在修 '+r.load })));
    this.hideContact();
    this.setData({ ...clean(), editor:ed, roleIndex, selectedRole, assignments, error:'', stale:false,
      assigned:hasJobs(mode,member,roleKey) });
    moveTop();
    if (!this.data.assigned && !['edit','create','bind'].includes(mode)) return this.onPreview();
  },
  changeEditor(patch) {
    if (!this.idle() || this.data.review || !this.data.editor || this.data.stale) return;
    this.setData({ ...patch, edited:true, error:'', stale:false });
    this.protect();
  },
  onEditField(e) {
    const key=e.currentTarget.dataset.key;
    if (['name','phone','userId'].includes(key)) this.changeEditor({ ['editor.'+key]:e.detail.value });
  },
  onPhoneMode(e) {
    const phoneMode=e.currentTarget.dataset.key;
    this.changeEditor({ 'editor.phoneMode':phoneMode, 'editor.phone':'' });
  },
  onBinding(e) { this.changeEditor({ 'editor.withBinding':e.detail.value, 'editor.userId':'' }); },
  onSelectRole(e) {
    const { jobs, editor:ed, member } = this.data;
    if (!ed?.canChangeRole) return;
    const roleIndex=Number(e.detail.value);
    const selectedRole=jobs[roleIndex];
    if (selectedRole) this.changeEditor({ roleIndex, selectedRole, assigned:hasJobs(ed.mode,member,selectedRole.key), assignmentIndex:0 });
  },
  onHandoff(e) { this.changeEditor({ assignmentIndex:Number(e.detail.value) }); },
  onPaste() {
    if (!this.idle() || !this.data.editor?.withBinding) return;
    const rev=this.rev;
    wx.getClipboardData({
      success:({ data })=>{
        if (!this.idle() || this.rev!==rev) return;
        const id=String(data || '').trim();
        if (!pending.isId(id)) return this.$toast('剪贴板中没有完整的绑定编号');
        this.changeEditor({ 'editor.userId':id });
      },
      fail:()=>{ if (this.alive()) this.$toast('请手动粘贴微信绑定编号'); }
    });
  },
  onPreview() {
    if (!this.idle() || !this.data.editor) return;
    try { return this.preview(prepare(this.data)); }
    catch(err) { this.setData({ error:err.message }); this.$toast(err.message); moveTop(); }
  },
  restoreEditor() {
    const mode=this.data.editor?.mode;
    if (!this.data.assigned && !['edit','create','bind'].includes(mode)) this.setData(clean());
  },
  async onCloseEditor() {
    if (!this.idle()) return;
    if (this.data.edited) {
      this.setData({ busy:true });
      const rev=this.rev;
      const { confirmed }=await confirmSensitive({title:'放弃本次修改',content:'尚未提交的变更将不再保留。',confirmText:'放弃'});
      if (!this.alive() || rev!==this.rev) return;
      this.setData({ busy:false });
      if (!confirmed) return;
    }
    const reload=this.data.stale;
    this.protect(false);
    this.setData({ ...clean(), error:'', stale:false });
    moveTop();
    if (reload) return this.refresh();
  }
};
module.exports = { editor, clean };

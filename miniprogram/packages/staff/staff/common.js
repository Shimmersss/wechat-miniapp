const { PERM, PERM_GROUPS, FIELD_LABELS } = require('../../../constants/roles');
const { confirmSensitive } = require('../../../utils/confirm');
const { operationPage, base } = require('../operation-page');
const pending = require('../../../utils/staff-pending');
const { titles } = pending;
const api = require('../../../api/index');

const permissions = Object.fromEntries(PERM_GROUPS.flatMap(g=>g.items));
const accents = { boss:'teal',manager:'blue',purchaser:'amber',warehouse:'teal',engineer:'blue',finance:'amber',sales:'mint' };
const fields = keys => keys.map(k=>FIELD_LABELS[k] || k).join('、');
const names = keys => keys.map(k=>permissions[k] || k).join('、');
const limits = [PERM.REFUND,PERM.PRICE_EDIT,PERM.STAFF_MANAGE,PERM.AUDIT_VIEW,PERM.AGENT_SETTLE,PERM.EXPORT];
const warnings = {
  disable:'停用后原微信会话立即失效，保留绑定。恢复在职后可重新登录。',
  enable:'恢复后，已绑定的微信可以重新登录员工端。',
  logout:'只结束现有员工会话。微信绑定保留，员工可以重新登录。',
  unbind:'解绑会结束原微信会话。需要管理员重新绑定，才能再次登录员工端。',
  bind:'请向员工本人核对微信绑定编号的末六位。绑定成功后，员工需重新登录。',
  role:'保存后对该岗位的所有员工生效。在用账号下次请求将按新权限校验。',
  create:'未绑定微信的员工暂时无法登录。可稍后从员工档案绑定。',
  edit:'更新后，下次请求按新岗位的权限和可见字段校验。'
};
function summary(r) {
  const risk = r.permissions.filter(p=>limits.includes(p));
  return { ...r, tone:accents[r.key || r.roleKey], sensitive:names(risk), readable:fields(r.visibleFields),
    available:PERM_GROUPS.map(group=>({ label:group.label,
      text:group.items.filter(([key])=>r.permissions.includes(key)).map(([,label])=>label).join('、')
    })).filter(row=>row.text) };
}
function impact(v) {
  const job = v.operation === 'role';
  const delta = [
    { title:'新增操作', value:names(v.add), tone:'plus' },
    { title:'新增可见字段', value:fields(v.expose), tone:'attention' },
    { title:'移除操作', value:names(v.remove), tone:'minus' },
    { title:'不再可见', value:fields(v.hide), tone:'minus' }
  ].filter(row=>row.value);
  const warning = v.operation === 'create' && v.bound ? warnings.bind : warnings[v.operation];
  return { ...v, job, delta, warning, title:titles[v.operation], sensitive:names(v.add.filter(p=>limits.includes(p))),
    changedRole:!!v.priorRole && v.roleLabel!==v.priorRole,
    changedName:!!v.priorName && v.name!==v.priorName,
    changedStatus:!!v.priorStatus && v.status!==v.priorStatus,
    caution:['unbind','disable','logout'].includes(v.operation) };
}
function prompt(view) {
  const lines = view.job ? [view.roleLabel+' · '+view.affected+' 人在职，'+view.bound+' 人已绑定'] :
    [view.name+' · '+(view.changedRole ? view.priorRole+' 改为 '+view.roleLabel : view.roleLabel)];
  if (view.bindingTail && ['bind','unbind','create'].includes(view.operation)) lines.push('微信绑定编号末六位 '+view.bindingTail);
  if (view.repairs) lines.push(view.repairs+' 张在修单 · '+(view.handoffLabel || '原分派不变'));
  if (view.expose.length) lines.push('新增可见 · '+fields(view.expose));
  else if (view.sensitive) lines.push('新增操作 · '+view.sensitive);
  if (view.caution || !view.job && !view.delta.length) lines.push(view.warning);
  if (view.job) lines.push('保存后立即生效。');
  return lines.join('\n');
}
const moveTop = () => wx.pageScrollTo({scrollTop:0,duration:0});
const initial = () => ({ ...base(), review:null, error:'', stale:false, loading:true, titles });
const common = {
  ...operationPage(pending),
  protect(active = true) {
    const next = active && !this.data.pending && !this.data.pendingIssue;
    if (next === !!this.protected || this.disposed) return;
    this.protected = next;
    if (next) wx.enableAlertBeforeUnload?.({ message:'还有未保存的员工或岗位变更。' });
    else wx.disableAlertBeforeUnload?.();
  },
  invalidate() {
    clearTimeout(this.timer);
    this.rev = (this.rev || 0) + 1;
    return this.rev;
  },
  onHide() {
    this.invalidate();
    this.hideContact?.();
    this.setData({ busy:false, loading:false });
  },
  onUnload() { this.disposed=true; clearTimeout(this.phoneTimer); this.invalidate(); },
  async preview(body) {
    if (!this.idle() || this.data.review || this.data.stale) return;
    const rev = this.invalidate();
    this.setData({ busy:true, error:'' });
    try {
      const result = await api.staff.preview(body);
      if (!this.alive() || this.rev!==rev) return;
      this.proposal = body;
      this.setData({ review:impact(result) });
      moveTop();
    } catch (err) {
      if (this.alive() && this.rev===rev) this.onWriteError(err);
    } finally { if (this.alive() && this.rev===rev) this.setData({ busy:false }); }
  },
  onRevise() {
    if (!this.idle()) return;
    this.proposal = null;
    this.setData({ review:null, error:'' });
    this.restoreEditor?.();
    moveTop();
  },
  async onApprove() {
    const { review, stale } = this.data;
    if (!this.idle() || !review || stale || !this.proposal) return;
    const rev = this.rev;
    this.setData({ busy:true });
    const { confirmed,reason } = await confirmSensitive({
      title:'确认'+review.title, content:prompt(review), needReason:true, confirmText:'确认'
    });
    if (!this.alive() || rev!==this.rev) return;
    this.setData({ busy:false });
    if (!confirmed) return;
    const payload = { ...this.proposal, reason, confirmed:true, reviewVersion:review.reviewVersion };
    return this.persist(review.operation, review.staffId || '', ({requestKey})=>api.staff.apply({ ...payload, requestKey }));
  },
  showReceipt(row,recovered=false) {
    this.savedReceipt = this.proposal = null;
    this.protect(false);
    this.setData({ review:null, error:'', stale:false });
    this.$toast(recovered?'原变更已生效':row.transferred?'已交接 '+row.transferred+' 张工单':'已保存','success');
    return this.afterReceipt(row);
  },
  afterAbsent() {
    this.proposal = null;
    this.setData({ review:null, error:'原操作未写入。请核对最新资料。', stale:true });
    return this.refresh();
  },
  onWriteError(err) {
    this.proposal = null;
    const error = err.message || '暂时无法保存变更';
    this.setData({ error, stale:Number(err.code)===409 && !/手机号|号码|微信已绑定|微信已被/.test(error), review:null });
    moveTop();
  }
};
module.exports = { permissions, fields, names, accents, summary, initial, common, moveTop, impact };

const api = require('../../../api/index');
const { confirmSensitive } = require('../../../utils/confirm');
const { maskMoney } = require('../../../utils/format');
const { isPhone } = require('../../../utils/validate');
const { moveTop } = require('./common');
const { references, blank, days } = require('./inputs');

const methods = ['微信','支付宝','现金','银行卡','其他'];
const names = { update:'更新进度', close:'交机结单', refund:'登记退款', cancel:'取消维修' };
const titles = { update:'更新维修进度', close:'确认交机结单', refund:'确认登记实际退款', cancel:'确认取消维修' };
const suggestedTerms = [{ label:'无质保',value:'0' },{ label:'30 天',value:'30' },{ label:'90 天',value:'90' },{ label:'180 天',value:'180' }];
const editorState = () => ({
  mode:'', form:{}, review:null, edited:false, names, methods, suggestedTerms, stale:false, fixing:false,
  loadingOptions:false, optionsIssue:'', engineers:[], engineerIndex:0, canAssign:false, showCost:false
});
function openForm(order,mode) {
  const { canAssign, today } = order;
  const previous = order.media.appearance || 0;
  const form = mode === 'update' ? {
    diagnosis:'', waitingParts:order.waitingParts, expectedAt:order.expectedAt || '', engineerId:order.engineerId || '',
    fault:order.fault, customer:order.customer || '', phone:'', ...blank()
  } : {
    amount:order.inventory ? '0' : '', method:methods[0], methodIndex:0, cost:'', costMethod:methods[0], costMethodIndex:0,
    warrantyDays:'', note:'', pickupName:'', ...blank()
  };
  return { ...editorState(), mode, form, canAssign, today, dates:days(today), attachmentLimit:Math.max(0,9-previous),
    paymentLimit:9-(order.media.payment||0), expenseLimit:9-(order.media.expense||0), pickupLimit:9-(order.media.pickup||0) };
}
function changes(order,form) {
  const patch = { version:order.version, photos:references(form.photos) };
  if (form.diagnosis.trim()) patch.diagnosis = form.diagnosis.trim();
  if (form.waitingParts !== order.waitingParts) patch.waitingParts = form.waitingParts;
  if (form.expectedAt !== (order.expectedAt || '')) {
    if (form.expectedAt && form.expectedAt < order.today) throw Error('新日期不能早于今天');
    patch.expectedAt = form.expectedAt;
  }
  if (!form.fault.trim()) throw Error('故障描述不能为空');
  if (form.fault.trim() !== order.fault) patch.fault = form.fault.trim();
  if (order.canAssign) {
    if ((order.engineerId || '') !== form.engineerId) patch.engineerId = form.engineerId;
    if (!order.inventory) {
      if (!form.customer.trim()) throw Error('请填写联系人');
      if (form.customer.trim() !== order.customer) patch.customer = form.customer.trim();
      if (form.phone.trim()) {
        if (!isPhone(form.phone.trim())) throw Error('请核对新手机号');
        patch.phone = form.phone.trim();
      }
    }
  }
  if (Object.keys(patch).length === 2 && !patch.photos.length) throw Error('尚未修改工单内容');
  return patch;
}
const amount = v => /^(0|[1-9]\d{0,11})(\.\d{1,2})?$/.test(v);
function financial({ mode, form:f, order, showCost }) {
  const version = order.version;
  if (mode === 'cancel') return { version, to:'cancelled' };
  if (!amount(f.amount)) throw Error(mode === 'refund' ? '请核对退款金额，最多两位小数' : '请填写本次实收，未新增收款填 0');
  const data = { version, amount:f.amount, method:f.method, proof:references(f.proof) };
  if (mode === 'refund') {
    if (!Number(f.amount)) throw Error('实际退款必须大于零');
    return { ...data, kind:'refund' };
  }
  if (!Number(f.amount) && f.paymentProof.length) throw Error('未新增收款，请移除收款凭证');
  if (order.canExpense && showCost) {
    if (!amount(f.cost) || !Number(f.cost)) throw Error('请填写实际新增费用，未发生费用可关闭登记');
    Object.assign(data,{ cost:f.cost, costMethod:f.costMethod, expenseProof:references(f.expenseProof) });
  }
  if (f.warrantyDays !== '') {
    if (!/^(0|[1-9]\d{0,3})$/.test(f.warrantyDays) || Number(f.warrantyDays)>3650) throw Error('质保天数请填 0 到 3650 的整数');
    data.warrantyDays = Number(f.warrantyDays);
  }
  return { ...data, paymentProof:references(f.paymentProof), pickupName:f.pickupName.trim(), note:f.note.trim() };
}
function confirmText(data,fields) {
  const { order, mode, review:r, privacy, engineers, engineerIndex } = data;
  const money = value => '¥' + maskMoney(value,privacy,2);
  const lines = [order.model + ' · ' + (order.inventory?'本店库存':'尾号 ' + order.phoneTail)];
  if (mode === 'update') {
    if (fields.engineerId !== undefined) lines.push('工程师 · ' + (engineers[engineerIndex]?.name || '暂不分派'));
    if (fields.phone || fields.customer) lines.push('变更联系资料' + (fields.phone ? ' · 新尾号 ' + fields.phone.slice(-4) : ''));
    if (fields.waitingParts !== undefined) lines.push(fields.waitingParts ? '正在等配件，暂不能结单。' : '配件已到齐，可以继续检修。');
    if (fields.expectedAt !== undefined) lines.push('预计完成 · ' + (fields.expectedAt || '待定'));
    if (fields.diagnosis || fields.fault || fields.photos.length) lines.push('保存本次检修记录，历史记录可查看。');
  } else if (mode === 'cancel') {
    lines.push('取消后无法继续修改本单。');
  } else {
    if (!order.inventory) lines.push((mode === 'refund' ? '已退款 ' + money(r.refund) : '本次实收 ' + money(r.payment)) +
      '，累计净收 ' + money(r.net));
    if (r.expense > 0) lines.push('新增费用 ' + money(r.expense));
    lines.push('请核对已实际办理的收支。这里只记账，不会发起支付或退款。');
  }
  if (r?.inventoryAfter === 'recheck') lines.push('设备将转入待复检。');
  return lines.join('\n');
}
const checkout = {
  onStart(e) {
    const mode = e.currentTarget.dataset.key, { order } = this.data;
    if (!this.idle() || this.data.mode || !order || !({
      update:order.canUpdate, close:order.canClose, refund:order.canRefund, cancel:order.canUpdate
    })[mode]) return;
    if (mode === 'cancel') {
      if (order.hasBalance) return this.$toast('请先退清已收款，再取消');
      if (order.hasParts) return this.$toast('请先核对原有领用配件');
    }
    this.formSeq++;
    this.hideSensitive();
    this.setData({ ...openForm(order,mode), error:'' });
    moveTop();
    if (mode === 'update') return this.loadEngineers(order);
    if (mode === 'cancel') return this.onReview();
  },
  onFix() {
    if (this.idle()) this.setData({ fixing:!this.data.fixing });
  },
  onMethod(e) {
    const field = e.currentTarget.dataset.field;
    const index = Number(e.detail.value);
    this.change({ ['form.'+field]:methods[index], ['form.'+field+'Index']:index });
  },
  onTerm(e) { this.change({ 'form.warrantyDays':String(e.currentTarget.dataset.value ?? '') }); },
  async onCost(e) {
    if (!this.idle() || !this.data.order?.canExpense) return;
    const showCost = e.detail.value;
    if (!showCost && (this.data.form.cost || this.data.form.expenseProof.length)) {
      this.setData({ busy:true });
      const { confirmed } = await confirmSensitive({ title:'移除本次费用', content:'已填的新增费用和费用凭证将从本次结单移除。', confirmText:'移除' });
      if (this.disposed || !this.__authOk) return;
      this.setData({ busy:false });
      if (!confirmed || !this.alive()) return;
    }
    this.change({ showCost, ...(!showCost ? { 'form.cost':'', 'form.expenseProof':[] } : {}) });
  },
  async onStop() {
    const { review, edited, mode, stale } = this.data;
    if (!this.idle() || !mode) return;
    if (review && mode !== 'cancel' && !stale) {
      this.setData({ review:null, error:'' });
      moveTop();
      return;
    }
    if (edited) {
      this.setData({ busy:true });
      const { confirmed } = await confirmSensitive({ title:stale?'重新读取工单':'放弃本次填写', content:'本次填写尚未提交，继续将丢弃这些内容。', confirmText:'继续' });
      if (!this.__authOk || this.disposed) return;
      this.setData({ busy:false });
      if (!confirmed || !this.alive()) return;
    }
    this.endEdit();
    return this.load();
  },
  endEdit() {
    this.protect(false);
    this.formSeq++;
    this.setData({ ...editorState(), error:'' });
    moveTop();
  },
  async onReview() {
    const { order, mode, privacy } = this.data;
    if (!this.idle() || this.data.loadIssue || !order || !mode || this.data.review || this.data.stale) return;
    if (mode === 'update') return this.onSubmit();
    if (mode !== 'cancel' && privacy) return this.$toast('请先显示金额，再核对收支');
    this.setData({ busy:true, error:'' });
    const rev = this.rev;
    try {
      const params = financial(this.data);
      const result = await api.repair.preview(order.id,{ operation:mode, ...params });
      if (!this.alive() || this.rev !== rev) return;
      this.reviewed = JSON.stringify(params);
      this.setData({ review:{ ...result, hasCost:result.totalCost != null, hasProfit:result.profit != null,
        term:result.warrantyDays == null ? '未约定' : result.warrantyDays ? result.warrantyDays+' 天 · 至 '+result.warrantyUntil : '无质保' } });
      moveTop();
    } catch (err) {
      if (this.alive() && this.rev === rev && !this.handleAccess(err)) this.onWriteError(err);
    } finally { if (this.alive() && this.rev === rev) this.setData({ busy:false }); }
  },
  async onSubmit() {
    const { order, mode, form, review, privacy, stale } = this.data;
    if (!this.idle() || this.data.loadIssue || !order || !mode || stale || this.data.loadingOptions) return;
    if (mode !== 'update' && !review) return;
    if (['close','refund'].includes(mode) && privacy) return this.$toast('请显示并核对金额后再确认');
    let fields;
    try {
      fields = mode === 'update' ? changes(order,form) : financial(this.data);
      if (mode !== 'update' && this.reviewed !== JSON.stringify(fields)) throw Error('工单内容有变化，请重新核对');
    } catch (err) { this.setData({ error:err.message }); return this.$toast(err.message); }
    const rev = this.rev;
    this.setData({ busy:true });
    const { confirmed, reason } = await confirmSensitive({ title:titles[mode], needReason:true,
      content:confirmText(this.data,fields), confirmText:mode === 'cancel'?'取消维修':'确认' });
    if (!this.alive() || rev !== this.rev) return;
    this.setData({ busy:false });
    if (!confirmed) return;
    const method = { update:'update', close:'close', refund:'payment', cancel:'transition' }[mode];
    const approved = review ? { confirmed:true, reviewVersion:review.reviewVersion } : {};
    return this.persist(mode,order.id,request=>api.repair[method](order.id,{ ...fields, reason,...approved,...request }));
  },
  onWriteError(err) {
    if (this.handleAccess(err)) return;
    const error = err.message || '未能确认这次修改';
    this.setData({ error, review:null, stale:Number(err.code) === 409 });
    if (this.alive()) moveTop();
  }
};
module.exports = { checkout, editorState };

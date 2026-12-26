const { storeTime } = require('../../../utils/format');
const { ROUTES, redirect } = require('../../../utils/router');
const { unitCode, serialValue } = require('../../../utils/scan');
const pending = require('../../../utils/loan-pending');
const events = require('../../../utils/events');
const theme = require('../../../utils/theme');

const shortTime = at => storeTime(at, 'MM-DD HH:mm');
const calendarDay = day => Number(day.slice(5,7)) + ' 月 ' + Number(day.slice(8)) + ' 日';
const codeOf = raw => {
  const code = unitCode(raw);
  return pending.isId(code) ? code.toLowerCase() : serialValue(code);
};
function device(item) {
  const specs = [item.ram, item.storage, item.color, item.condition === 'new' ? '全新' : item.grade].filter(Boolean);
  return { ...item, tail: item.unitId?.slice(-6).toUpperCase() || '', specs: specs.join(' · '), key: item.unitId || 'incoming-' + item.position };
}
function describe(row) {
  const { count, openCount, recheckCount, daysLeft, dueAt, type, readyCount } = row;
  const late = openCount && daysLeft < 0;
  const due = openCount && daysLeft === 0;
  const progress = count ? Math.round((count - openCount) * 100 / count) : 0;
  const stage = late ? '逾期 ' + (-daysLeft) + ' 天' : due ? '今天到期' : openCount ?
    (daysLeft === 1 ? '明天到期' : daysLeft < 7 ? daysLeft + ' 天后到期' : dueAt.slice(5).replace('-', '/') + ' 到期')
    : recheckCount ? (recheckCount === readyCount ? '待完结' : '待复检') : '已完结';
  return {
    ...row, inspectCount: recheckCount - (readyCount || 0), progress, stage, tone: late ? 'late' : due ? 'due' : !openCount && !recheckCount ? 'done' : '',
    direction: type === 'loan_out' ? '出借' : '借入', outgoing: type === 'loan_out',
    dueLabel: calendarDay(dueAt), stamp: shortTime(row.createdAt),
    modelsText: (row.models || []).map(m => m.name + (m.count > 1 ? ' × ' + m.count : '')).join('、')
  };
}
const base = () => ({
  pending: null, pendingIssue: '', error: '', busy: false, saving: false, scanning: false, uploading: false,
  dark: theme.get() === 'dark'
});
const common = {
  alive() { return this.__authOk && this.__visible && !this.disposed; },
  idle() {
    const d = this.data;
    return this.alive() && !d.pending && !d.pendingIssue && !d.saving && !d.busy && !d.uploading && !d.scanning;
  },
  resume() {
    this.setData({ dark: theme.get() === 'dark' });
    if (!this.data.saving) this.readPending();
  },
  readPending() {
    try {
      const row = pending.read(this.data.user);
      this.setData({ pending: row, pendingIssue: '' });
      return !!row;
    } catch (error) {
      this.setData({ pendingIssue: error.message });
      return true;
    }
  },
  async onResolve() {
    const { pending: row, saving, user } = this.data;
    if (!row || saving || !this.alive()) return;
    this.setData({ saving: true, pendingIssue: '' });
    try {
      const receipt = await pending.check(user, row);
      if (!this.__authOk || this.disposed) return;
      if (!this.__visible) {
        if (receipt) this.savedReceipt = receipt;
        else this.unwritten = row;
        return;
      }
      this.setData({ pending: null, saving: false, error: '' });
      if (!receipt) {
        this.$toast('原操作未写入，可重新核对后提交');
        if (this.afterAbsent) return this.afterAbsent(row);
        return;
      }
      return this.showReceipt(receipt, true);
    } catch (error) {
      if (this.alive()) this.setData({ pendingIssue: error.message || '未能核实结果，请重试' });
    } finally { if (this.__authOk && !this.disposed) this.setData({ saving: false }); }
  },
  async persist(operation, id, attempt) {
    if (!this.idle() || this.readPending()) return;
    this.setData({ saving: true, error: '' });
    try {
      const result = await pending.write(this.data.user, operation, id, attempt);
      if (!this.__authOk || this.disposed) return;
      if (!this.__visible) { this.savedReceipt = result; return; }
      this.setData({ saving: false });
      return this.showReceipt(result);
    } catch (error) {
      if (!this.__authOk || this.disposed) return;
      if (this.readPending()) {
        this.protect?.();
        if (this.alive()) wx.pageScrollTo({scrollTop:0,duration:0});
        return;
      }
      const msg = error.message || '提交未完成，请重试';
      this.setData({ error: msg });
      this.onWriteError?.(error);
      if (this.alive()) this.$toast(msg);
    } finally { if (this.__authOk && !this.disposed) this.setData({ saving: false }); }
  },
  showReceipt(receipt, recovered = false) {
    this.savedReceipt = null;
    events.emit('inventory:changed', { loanId: receipt.id });
    this.$toast(recovered ? '已核对原操作' : ({
      create: '交接已登记', return: '归还已登记', recheck: '复检已完结', void: '借还单已作废'
    })[receipt.operation], 'success');
    if (this.afterReceipt) return this.afterReceipt(receipt);
    if (!receipt.deleted) return redirect(ROUTES.LOAN_DETAIL, { id: receipt.id });
    return redirect(ROUTES.LOANS);
  },
  onKeep() {}
};
module.exports = { shortTime, calendarDay, codeOf, describe, device, common, base };

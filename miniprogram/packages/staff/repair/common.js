const { PERM } = require('../../../constants/roles');
const { REPAIR_STATUS } = require('../../../constants/status');
const { storeTime } = require('../../../utils/format');
const { unitCode, serialValue } = require('../../../utils/scan');
const { ROUTES, redirect } = require('../../../utils/router');
const events = require('../../../utils/events');
const pending = require('../../../utils/repair-pending');
const { base, operationPage } = require('../operation-page');

const permission = [PERM.REPAIR_HANDLE, PERM.REPAIR_CASH, PERM.REPAIR_QUOTE];
const clock = time => storeTime(time, 'MM-DD HH:mm');
const stamp = time => storeTime(time, 'YYYY-MM-DD HH:mm');
const dayText = day => day ? Number(day.slice(5,7)) + ' 月 ' + Number(day.slice(8)) + ' 日' : '';
const sources = { external: '客户送修', inventory: '本店库存' };
function codeOf(raw) {
  const value = unitCode(raw);
  return pending.isId(value) ? value.toLowerCase() : serialValue(value);
}
function describe(row) {
  const { status, daysLeft: days, waitingParts, expectedAt, previous } = row;
  const active = !['completed','cancelled'].includes(status);
  const due = expectedAt ? '预计完成' : '跟进';
  const date = days === 0 ? '今天' : days === 1 ? '明天' : expectedAt ? dayText(expectedAt) : days + ' 天后';
  const stage = !active ? REPAIR_STATUS[status].label : days < 0 ? '超期 ' + -days + ' 天' : date + due;
  const tone = !active ? status === 'completed' ? 'done' : 'ended' : days < 0 ? 'late' : days === 0 ? 'due' : '';
  const owner = row.engineer || '待分派';
  const assigned = row.assigned ?? !!row.engineerId;
  const state = active && waitingParts ? '待配件' : active && !assigned ? '待分派' :
    status === 'pending_pickup' ? '待取机' : status === 'pending_confirm' ? '待确认' : REPAIR_STATUS[status]?.label;
  return {
    ...row, active, stage, tone, owner, state, source: sources[row.kind],
    inventory: row.kind === 'inventory', specs: [row.ram,row.storage,row.color].filter(Boolean).join(' · '),
    created: stamp(row.createdAt), short: clock(row.createdAt), completed: row.completedAt && stamp(row.completedAt),
    previous: previous && precedent(previous)
  };
}
function precedent(previous) {
  const { warrantyDays: days, warrantyUntil, withinDays } = previous;
  return { ...previous, date: storeTime(previous.completedAt,'YYYY-MM-DD'),
    term: days > 0 ? (withinDays ? '接修时仍在质保期' : '接修时已过质保期') + ' · 到 ' + warrantyUntil :
      days === 0 ? '上次维修无质保' : '上次未登记质保' };
}
function moveTop() { wx.pageScrollTo({ scrollTop: 0, duration: 0 }); }
const common = {
  ...operationPage(pending),
  showReceipt(receipt, recovered = false) {
    this.savedReceipt = null;
    events.emit('inventory:changed', { repairId: receipt.id });
    this.$toast(receipt.reassigned ? '原操作已生效，工单已转交' : recovered ? '已核对原操作' : ({
      create:'已接修', update:'维修进度已更新', close:'已结单', refund:'实际退款已登记', cancel:'维修已取消'
    })[receipt.operation], 'success');
    this.protect?.(false);
    if (this.afterReceipt) return this.afterReceipt(receipt);
    if (receipt.reassigned) return redirect(ROUTES.REPAIR_BOARD);
    return redirect(ROUTES.REPAIR_DETAIL, { id: receipt.id });
  },
  onPrevious() {
    const id = (this.data.order || this.data.check)?.previous?.id;
    if (id && this.idle()) this.$go(ROUTES.REPAIR_DETAIL, { id });
  },
  protect(active = true) {
    const next = active && !this.data.pending && !this.data.pendingIssue;
    if (next === !!this.protected || this.disposed) return;
    this.protected = next;
    if (next) wx.enableAlertBeforeUnload?.({ message:'维修单还有未提交的内容，离开后不再保留。' });
    else wx.disableAlertBeforeUnload?.();
  }
};
module.exports = { base, common, permission, describe, clock, stamp, codeOf, dayText, precedent, sources, moveTop };

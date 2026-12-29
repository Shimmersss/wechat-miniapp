const { storeTime } = require('../../../utils/format');
const { ROUTES, redirect } = require('../../../utils/router');
const { unitCode, serialValue } = require('../../../utils/scan');
const pending = require('../../../utils/loan-pending');
const events = require('../../../utils/events');
const { base, operationPage } = require('../operation-page');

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
const common = {
  ...operationPage(pending),
  showReceipt(receipt, recovered = false) {
    this.savedReceipt = null;
    events.emit('inventory:changed', { loanId: receipt.id });
    this.$toast(recovered ? '已核对原操作' : ({
      create: '交接已登记', return: '归还已登记', recheck: '复检已完结', void: '借还单已作废'
    })[receipt.operation], 'success');
    if (this.afterReceipt) return this.afterReceipt(receipt);
    if (!receipt.deleted) return redirect(ROUTES.LOAN_DETAIL, { id: receipt.id });
    return redirect(ROUTES.LOANS);
  }
};
module.exports = { shortTime, calendarDay, codeOf, describe, device, common, base };

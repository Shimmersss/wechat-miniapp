const { storeTime } = require('../../../utils/format');
const { SETTLEMENT_STATUS } = require('../../../constants/status');
const { pending, remember, forget } = require('../../../utils/settlement-pending');

const LIMIT = 100;
const validId = id => /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const tail = id => String(id || '').replace(/-/g, '').slice(-8).toUpperCase();

function display(row) {
  const reversal = row.kind === 'reversal';
  const status = reversal ? row.status === 'settled' ? '已抵扣' : '待抵扣' : SETTLEMENT_STATUS[row.status]?.label;
  return {
    ...row, statusText: status, shortNo: tail(row.orderId), agentNo: tail(row.agentId),
    createdText: storeTime(row.createdAt), settledText: storeTime(row.settledAt),
    reversal, cancelled: row.status === 'reversed'
  };
}

function selection(picked, list) {
  const visible = list.filter(item => item.status === 'pending');
  const count = Object.keys(picked).length;
  const shown = visible.filter(item => picked[item.id]).length;
  return {
    picked, count, outside: count - shown, all: shown > 0 && visible.length === shown, available: visible.length > 0
  };
}

function toggle(picked, rows, all) {
  const result = { ...picked };
  const pending = rows.filter(row => row.status === 'pending');
  const remove = all ? pending.every(row => result[row.id]) : !!result[pending[0]?.id];
  for (const item of pending) {
    if (remove) delete result[item.id];
    else if (!result[item.id]) {
      if (Object.keys(result).length === LIMIT) break;
      result[item.id] = { id: item.id, name: item.name, agentId: item.agentId, shortNo: item.shortNo, amount: item.amount };
    }
  }
  return result;
}

function review(preview, picked) {
  const chosen = Object.values(picked);
  if (!/^[0-9a-f]{64}$/.test(preview?.revision) || preview.count !== chosen.length ||
      !Array.isArray(preview.groups) || !preview.groups.length || preview.groups.length !== preview.agents)
    throw Error('核对结果不完整，请刷新重试');
  const grouped = new Set();
  const groups = preview.groups.map(group => {
    const rows = chosen.filter(item => item.agentId === group.id);
    if (!rows.length || group.count !== rows.length || grouped.has(group.id)) throw Error('收款人已变化，请重新选择');
    grouped.add(group.id);
    return { ...group, rows, shortNo: tail(group.id) };
  });
  if (chosen.some(row => !grouped.has(row.agentId))) throw Error('核对结果缺少收款人');
  return { ...preview, groups };
}

module.exports = { validId, tail, display, selection, toggle, review, pending, remember, forget, LIMIT };

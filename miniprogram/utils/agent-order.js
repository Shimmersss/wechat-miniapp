const { SETTLEMENT_STATUS } = require('../constants/status');
const { storeTime } = require('./format');

const shortNo = id => String(id || '').replace(/-/g, '').slice(-8).toUpperCase();

function orderRow(item) {
  const reversed = item.earningStatus === 'reversed';
  const hint = item.reversalStatus === 'settled' ? '退货已抵扣'
    : item.reversalStatus === 'pending' ? '退货待抵扣'
      : reversed ? '退货已冲回' : SETTLEMENT_STATUS[item.earningStatus]?.label || '查看收益';
  return {
    ...item, shortNo: shortNo(item.id), hint,
    specs: [item.storage, item.ram && '运行内存 ' + item.ram].filter(Boolean).join(' · '),
    createdText: storeTime(item.createdAt), lockText: storeTime(item.lockExpiresAt, 'MM-DD HH:mm')
  };
}

// 到期以服务端时间为准，重新查询后才改变锁定状态。
function expiryDelay(list, serverTime) {
  const deadlines = list.filter(row => row.status === 'locked').map(row => Date.parse(row.lockExpiresAt)).filter(Number.isFinite);
  const now = Date.parse(serverTime);
  return deadlines.length && Number.isFinite(now) ? Math.max(5000, Math.min(...deadlines) - now + 1000) : null;
}

module.exports = { orderRow, shortNo, expiryDelay };

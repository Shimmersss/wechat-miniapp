const { operations, isId } = require('./operation-pending');
const { can } = require('./permission');
const { PERM } = require('../constants/roles');
const api = require('../api/index');

module.exports = operations({
  name: '盘点', keyPrefix: 'stocktake',
  titles: {
    'sessions.create': '开启盘点', 'sessions.scan': '盘点扫码', 'sessions.undo': '撤销扫码',
    'sessions.close': '结束盘点', 'sessions.cancel': '作废盘点单', 'records.resolve': '处理盘点差异'
  },
  allowed: user => can(user, PERM.STOCKTAKE) && can(user, PERM.INVENTORY_VIEW),
  needsId: op => op !== 'sessions.create',
  reconcile: body => api.inventory.checkStocktake(body),
  valid(result, row) {
    switch (row.operation) {
      case 'sessions.create': return isId(result.sessionId);
      case 'records.resolve': return result.reportId === row.id && isId(result.resolutionId);
    }
    if (result.sessionId !== row.id) return false;
    switch (row.operation) {
      case 'sessions.scan': return Array.isArray(result.list) && result.list.length > 0 &&
        result.list.every(x => isId(x?.scanId) && ['duplicate','matched','unknown','out_of_scope'].includes(x.result));
      case 'sessions.close': return isId(result.reportId);
      case 'sessions.cancel': return result.cancelled === true;
      case 'sessions.undo': return !!result.reversed;
      default: return false;
    }
  }
});

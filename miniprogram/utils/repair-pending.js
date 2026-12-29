const { operations, isId } = require('./operation-pending');
const { can } = require('./permission');
const { PERM } = require('../constants/roles');
const { REPAIR_STATUS } = require('../constants/status');
const api = require('../api/index');

module.exports = operations({
  name: '维修', keyPrefix: 'repair',
  titles: { create: '维修接单', update: '更新维修单', close: '交机结单', refund: '维修退款', cancel: '取消维修单' },
  allowed: user => can(user, [PERM.REPAIR_HANDLE, PERM.REPAIR_CASH, PERM.REPAIR_QUOTE]),
  needsId: op => op !== 'create',
  reconcile: body => api.repair.reconcile(body),
  valid: (result, row) => result.state === 'committed' && result.reassigned === true ||
    (row.operation === 'create' ? isId(result.id) : result.id === row.id) &&
    Object.keys(REPAIR_STATUS).includes(result.status) && Number.isInteger(result.version) && result.version > 0
});

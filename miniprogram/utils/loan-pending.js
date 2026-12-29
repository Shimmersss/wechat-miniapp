const { operations, isId } = require('./operation-pending');
const { can } = require('./permission');
const { PERM } = require('../constants/roles');
const api = require('../api/index');

module.exports = operations({
  name: '借还', keyPrefix: 'loan',
  titles: { create: '建单交接', return: '登记归还', recheck: '复检完结', void: '作废借还单' },
  allowed: user => can(user, PERM.LOAN_MANAGE),
  needsId: op => op !== 'create',
  reconcile: body => api.loan.reconcile(body),
  valid: (result, row) => (row.operation === 'create' ? isId(result.id) : result.id === row.id) &&
    Number.isInteger(result.version) && result.version > 0 &&
    (row.operation === 'void' ? result.deleted === true : ['active','closed','returned_recheck'].includes(result.status))
});

const { operations } = require('./operation-pending');
const { can } = require('./permission');
const { PERM } = require('../constants/roles');
const api = require('../api/index');

module.exports = operations({
  name: '库存', keyPrefix: 'stock_unit',
  titles: {
    price:'单机改价', edit:'档案编辑', saveAlbum:'实拍更新', recheck:'复检', restock:'重新入库',
    withdrawal:'可售状态调整', soldArchive:'已售归档调整', void:'设备删除', flags:'展示调整', 'flags.batch':'批量转发设置'
  },
  allowed: user => can(user, PERM.INVENTORY_VIEW),
  needsId: op => op !== 'flags.batch',
  reconcile: data => api.inventory.checkSubmission(data),
  valid: (result, row) => result.state === 'committed' && (row.operation === 'flags.batch'
    ? Number.isInteger(result.updated) && result.updated >= 1 && result.updated <= 100 && typeof result.shareAgent === 'boolean'
    : result.id === row.id)
});

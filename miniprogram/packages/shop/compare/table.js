const { productInfo } = require('../../../utils/product-info');

const mainFields = ['condition', 'grade', 'battery', 'repairStatus', 'storage', 'ram', 'color', 'version',
  'activation', 'warrantyUntil', 'warrantyDays', 'networkLock', 'idLock'];

/** 没有公开的参数按缺失处理，失效的整列不参与差异判断。 */
function comparison(list) {
  const columns = list.map(unit => {
    if (unit.unavailable) return null;
    const info = productInfo(unit).info;
    if (unit.condition === 'used' || unit.condition === 'new') {
      info.unshift({ key: 'condition', label: '新旧', value: unit.condition === 'new' ? '全新' : '二手' });
    }
    if (unit.desc) info.push({ key: 'description', label: '机况说明', value: unit.desc });
    return new Map(info.map(item => [item.key, item]));
  });
  const keys = new Set(mainFields);
  columns.forEach(column => column?.forEach((item, key) => keys.add(key)));
  const rows = [];
  for (const key of keys) {
    const field = columns.find(column => column?.has(key))?.get(key);
    if (!field) continue;
    const values = columns.map((column, i) => ({
      id: list[i].id, unavailable: !column, value: column?.get(key)?.value || ''
    }));
    const distinct = new Set(values.filter(v => !v.unavailable).map(v => v.value));
    rows.push({ key, label: field.label, values, different: distinct.size > 1 });
  }
  return { rows, differences: rows.filter(row => row.different), active: columns.filter(Boolean).length };
}
module.exports = { comparison };

/** 列表、筛选面板和服务端统计使用同一套连续价段，边界精确到分。 */
const PRICE_RANGES = [
  { label: '不限价格', min: '', max: '' },
  { label: '2千内', min: '', max: '1999.99' },
  { label: '2–4千', min: '2000', max: '3999.99' },
  { label: '4–6千', min: '4000', max: '5999.99' },
  { label: '6–8千', min: '6000', max: '7999.99' },
  { label: '8千起', min: '8000', max: '' }
];

const BATTERY_OPTIONS = [
  { value: '', label: '不限' },
  { value: '100', label: '100%' },
  { value: '95', label: '≥ 95%' },
  { value: '90', label: '≥ 90%' },
  { value: '85', label: '≥ 85%' },
  { value: '80', label: '≥ 80%' }
];

module.exports = { PRICE_RANGES, BATTERY_OPTIONS };

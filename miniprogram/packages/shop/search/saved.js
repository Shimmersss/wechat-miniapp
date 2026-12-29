const { EMPTY_FILTERS, tagsFor, priceError, showBattery } = require('../../../utils/shop-filter');

const MAX = 8;
const limits = { modelId:60, storage:80, category:60, brand:50, grade:40, color:80, modelName:120, modelCategory:60 };
function safe(value, size = 100) {
  if (typeof value !== 'string' || value.length > size) return false;
  const text = value.normalize ? value.normalize('NFKC') : value;
  return !/[\u0000-\u001f]|:\/\/|\d(?:[ -]?\d){10,}/.test(text);
}

// 自定义分类和型号的系统编号可能含连续的十进制数字。仅在对应筛选字段接受完整 UUID。
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function condition(keyword, draft, names = {}) {
  if (!safe(keyword) || keyword.trim() !== keyword || !draft || typeof draft !== 'object' || !names || typeof names !== 'object') return null;
  const filters = { ...EMPTY_FILTERS };
  for (const k of Object.keys(filters)) {
    const v = draft[k] ?? '';
    const knownId = ['modelId','category','modelCategory'].includes(k) && typeof v === 'string' && identifier.test(v);
    if (!knownId && !safe(v, limits[k] || 40)) return null;
    filters[k] = v;
  }
  if (priceError(filters.priceMin,filters.priceMax) || !['','new','used'].includes(filters.condition)
    || !['','price_asc','price_desc'].includes(filters.sort) || filters.brandKey
    || (filters.batteryMin && (!showBattery(filters) || !/^\d{1,3}$/.test(filters.batteryMin) || Number(filters.batteryMin)>100))) return null;
  const labels = {};
  for (const key of ['brand','category']) if (filters[key] && safe(names[key],100)) labels[key] = names[key];
  const terms = tagsFor(filters, labels).map(tag => tag.label);
  if (keyword) terms.unshift(keyword);
  if (!terms.length) return null;
  if (filters.sort) terms.push(filters.sort === 'price_asc' ? '低价优先' : '高价优先');
  return { keyword, filters, names:labels, title:terms[0], subtitle:terms.slice(1).join(' · ') || '全部现货' };
}
// 仅记账号主动选择的条件，不保存响应、报价、签名地址或设备编号。
const signature = item => JSON.stringify([item.keyword, item.filters]);

function read(key, forWrite = false) {
  if (!key) return [];
  try {
    const stored = wx.getStorageSync(key);
    if (stored == null || stored === '') return [];
    if (!Array.isArray(stored)) throw Error();
    const valid = stored.slice(0,MAX).map(row => row && condition(row.keyword,row.filters,row.names)).filter(Boolean);
    if (forWrite && valid.length !== stored.length) throw Error();
    return valid;
  } catch (_) {
    if (forWrite) throw Error('无法核对已存条件，请稍后再试');
    return [];
  }
}
function write(key, rows) {
  if (!key) throw Error('当前分享不保存条件');
  if (rows.length > MAX) throw Error('最多保存 8 组，请先移除旧条件');
  try {
    const value = rows.map(({keyword,filters,names}) => ({keyword,filters,names}));
    if (rows.length) wx.setStorageSync(key, value);
    else wx.removeStorageSync(key);
    if (JSON.stringify(read(key,true).map(signature)) !== JSON.stringify(rows.map(signature))) throw Error();
  } catch (_) { throw Error('操作未完成，请检查本机存储空间'); }
}
module.exports = { safe, condition, read, write, signature };

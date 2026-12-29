/** 首页、分类和搜索共用的条件。价格、命中数和公开字段始终以当前渠道的服务端结果为准。 */
const { SHOP_BRANDS, PAGE_SIZE, PHONE_CATEGORY, findBrandEntry } = require('../constants/shop-brands');
const { PRICE_RANGES, BATTERY_OPTIONS } = require('../constants/shop-ranges');
const { money } = require('./format');

const EMPTY_SCOPE = { brand: '', brandKey: '', category: '', modelId: '', modelName: '', modelCategory: '' };
const EMPTY_FILTERS = { ...EMPTY_SCOPE, condition: '', storage: '', color: '', grade: '', batteryMin: '', priceMin: '', priceMax: '', sort: '' };

/** 首页入口固定展示，按 8 个一页分组；品牌展开由服务端完成，前端只传入口 key */
function brandTiles(baseUrl = '', webp = false) {
  const tiles = SHOP_BRANDS.map((tile) => ({ key: tile.key, label: tile.label, type: tile.type, image: baseUrl ? `${baseUrl}/${tile.key}.png${webp ? '?format=webp' : ''}` : '' }));
  const pages = [];
  for (let i = 0; i < tiles.length; i += PAGE_SIZE) pages.push({ index: pages.length, tiles: tiles.slice(i, i + PAGE_SIZE) });
  return pages;
}

/** 点首页入口后的筛选条件：再点一次取消；入口、品牌、分类、型号互斥 */
function applyBrandTile(filters, key) {
  const next = { ...filters, brand: '', brandKey: '', category: '', modelId: '', modelName: '', modelCategory: '' };
  if (filters.brandKey === key || !findBrandEntry(key)) return withoutPhoneOnly(next);
  return withoutPhoneOnly({ ...next, brandKey: key });
}

/** 当前条件限定的分类：入口优先，其次是筛选抽屉选的分类；空串表示不限 */
function scopeCategory(filters) {
  if (filters.modelId && filters.modelCategory) return filters.modelCategory;
  const entry = filters.brandKey ? findBrandEntry(filters.brandKey) : null;
  if (entry) return entry.type === 'category' ? entry.category : PHONE_CATEGORY;
  return filters.category || '';
}

/** 电池健康只对手机有意义；范围不含手机时隐藏并清掉电池条件 */
function showBattery(filters) {
  const category = scopeCategory(filters);
  return !category || category === PHONE_CATEGORY;
}

function withoutPhoneOnly(filters) {
  return showBattery(filters) ? filters : { ...filters, batteryMin: '' };
}

/** 去掉空值后作为 /shop/units 的查询参数；型号名称与所属分类仅供展示和计算可用选项 */
function toQuery(filters) {
  const query = {};
  Object.keys(EMPTY_FILTERS).forEach((k) => {
    if (k !== 'modelName' && k !== 'modelCategory' && filters[k] !== '' && filters[k] !== undefined) query[k] = filters[k];
  });
  return query;
}

function priceError(min, max) {
  const valid = (v) => v === '' || /^\d{1,9}(\.\d{1,2})?$/.test(String(v));
  if (!valid(min) || !valid(max)) return '价格须为非负金额，最多两位小数';
  if (min !== '' && max !== '' && Number(min) > Number(max)) return '最低价不能高于最高价';
  return '';
}

function chooseModel(draft, model) {
  return withoutPhoneOnly({ ...draft, ...EMPTY_SCOPE, modelId: model?.id || '', modelName: model?.name || '',
    modelCategory: model?.category || '' });
}

function priceTag(filters) {
  const { priceMin: min, priceMax: max } = filters;
  if (min === '' && max === '') return '';
  if (max === '') return '¥' + money(min) + ' 起';
  if (min === '') return '不超过 ¥' + money(max);
  return '¥' + money(min) + ' 至 ' + money(max);
}

function tagsFor(filters, names = {}) {
  const tags = [];
  const tag = (key, label) => { if (label) tags.push({ key, label }); };
  if (filters.brandKey) tag('brandKey', findBrandEntry(filters.brandKey)?.label);
  if (filters.category) tag('category', names.category || filters.category);
  if (filters.brand) tag('brand', names.brand || filters.brand);
  if (filters.modelId) tag('modelId', filters.modelName || '已选型号');
  if (filters.condition) tag('condition', filters.condition === 'new' ? '全新' : '二手');
  tag('storage', filters.storage);
  tag('color', filters.color);
  tag('grade', filters.grade);
  if (filters.batteryMin) tag('batteryMin', '电池 ≥ ' + filters.batteryMin + '%');
  tag('price', priceTag(filters));
  return tags;
}

function removeTag(filters, key) {
  if (key === 'price') return { ...filters, priceMin: '', priceMax: '' };
  if (key === 'modelId') return { ...filters, modelId: '', modelName: '', modelCategory: '' };
  if (key === 'scope') return { ...filters, ...EMPTY_SCOPE };
  if (!Object.prototype.hasOwnProperty.call(EMPTY_FILTERS, key)) return filters;
  return { ...filters, [key]: '' };
}

function filterCount(filters) {
  return ['brandKey','brand','category','modelId','condition','storage','color','grade','batteryMin']
    .filter(key => filters[key]).length + (filters.priceMin !== '' || filters.priceMax !== '' ? 1 : 0);
}

module.exports = { EMPTY_FILTERS, PRICE_RANGES, BATTERY_OPTIONS, brandTiles, applyBrandTile, scopeCategory,
  showBattery, toQuery, priceError, filterCount, chooseModel, tagsFor, removeTag };

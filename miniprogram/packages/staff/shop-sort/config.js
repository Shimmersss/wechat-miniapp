/** 商城综合排序：规则顺序即优先级。默认值与服务端 cloudfunctions/common/shop-sort.js 一致，未设置时为“置顶 → 新上架”。 */
const DEFAULT_SHOP_SORT = {
  rules: [
    { key: 'pinned', enabled: true },
    { key: 'newest', enabled: true, dir: 'desc' },
    { key: 'brand', enabled: false },
    { key: 'views', enabled: false },
    { key: 'price', enabled: false, dir: 'asc' }
  ],
  brandOrder: [],
  viewDays: 7
};

const RULE_META = {
  pinned: { label: '手动置顶', hint: '置顶设备按下方列表的先后排在最前' },
  newest: { label: '上架时间', dirs: [{ value: 'desc', label: '新上架在前' }, { value: 'asc', label: '库龄长在前' }] },
  brand: { label: '品牌顺序', hint: '按下方品牌先后排列，未列出的品牌排在后面' },
  views: { label: '浏览热度', hint: '近期商品页被看得多的排前面' },
  price: { label: '价格', dirs: [{ value: 'asc', label: '低价在前' }, { value: 'desc', label: '高价在前' }] }
};

const VIEW_DAY_OPTIONS = [3, 7, 14, 30];
const PIN_LIMIT = 20;
const BRAND_LIMIT = 30;

/** 服务端未保存过（{}）或数据不完整时回到默认值；保留已保存规则的顺序。 */
function mergeShopSort(config) {
  const fallback = JSON.parse(JSON.stringify(DEFAULT_SHOP_SORT));
  if (!config || !Array.isArray(config.rules)) return fallback;
  const keys = fallback.rules.map(rule => rule.key);
  const saved = config.rules.filter(rule => rule && keys.includes(rule.key));
  if (saved.length !== keys.length || new Set(saved.map(rule => rule.key)).size !== keys.length) return fallback;
  return {
    rules: saved.map((rule) => {
      const base = fallback.rules.find(item => item.key === rule.key);
      const dirs = RULE_META[rule.key].dirs;
      const next = { key: rule.key, enabled: rule.enabled === true };
      if (dirs) next.dir = dirs.some(dir => dir.value === rule.dir) ? rule.dir : base.dir;
      return next;
    }),
    brandOrder: Array.isArray(config.brandOrder) ? config.brandOrder.filter(v => typeof v === 'string').slice(0, BRAND_LIMIT) : [],
    viewDays: Number.isInteger(config.viewDays) && config.viewDays >= 1 && config.viewDays <= 90 ? config.viewDays : fallback.viewDays
  };
}

module.exports = { DEFAULT_SHOP_SORT, RULE_META, VIEW_DAY_OPTIONS, PIN_LIMIT, BRAND_LIMIT, mergeShopSort };

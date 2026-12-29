const { brandRank, findBrandEntry } = require('../constants/shop-brands');
const { scopeCategory } = require('./shop-filter');

function modelView(model, condition) {
  const countKey = condition === 'new' ? 'fresh' : condition === 'used' ? 'used' : 'total';
  const priceKey = condition === 'new' ? 'newPrice' : condition === 'used' ? 'usedPrice' : 'price';
  return { id: model.id, name: model.name, count: model[countKey], price: model[priceKey] ?? null };
}

function normalized(value) {
  const text = String(value || '');
  return (text.normalize ? text.normalize('NFKC') : text).toLowerCase().replace(/[\s-]+/g, '');
}

// 目录只留在组件实例里，传给视图的数据按批显示。快速查找同时匹配品牌、系列与型号。
function directory(categories) {
  const rows = [], kinds = [];
  for (const category of categories) {
    const brands = [];
    for (const brand of category.brands) {
      brands.push({ label: brand.label || brand.value, value: brand.value });
      for (const series of brand.series) {
        for (const model of series.models) {
          if (!model.total) continue;
          const label = brand.label || brand.value;
          const key = [category.label, brand.value, label, series.label, model.name].map(normalized).join(' ');
          rows.push({ model, category: category.value, kind: category.label, brand: brand.value, label, key });
        }
      }
    }
    if (brands.length) kinds.push({ label: category.label, value: category.value, brands });
  }
  return { rows, kinds };
}

function position(catalog, draft) {
  const selected = draft.modelId && catalog.rows.find(row => row.model.id === draft.modelId);
  const kind = catalog.kinds.find(k => k.value === (selected?.category || scopeCategory(draft))) || catalog.kinds[0];
  const entry = findBrandEntry(draft.brandKey);
  const brand = selected?.brand || (entry?.type === 'brand'
    ? kind?.brands.find(b => brandRank(b.value, b.label) === brandRank(entry.names[0]))?.value
    : draft.brand);
  return { kind: kind?.value || '', brand: brand || '' };
}

function searchModels(catalog, { kind, brand, input, condition }) {
  const terms = input.trim().split(/\s+/).map(normalized).filter(Boolean);
  const rows = [], brands = catalog.kinds.find(k => k.value === kind)?.brands || [];
  for (const record of catalog.rows) {
    if (terms.length) {
      if (!terms.every(term => record.key.includes(term))) continue;
    } else if (record.category !== kind || (brand && record.brand !== brand)) continue;
    const view = modelView(record.model, condition);
    if (view.count) rows.push({ ...view, category: record.category, label: record.label, kind: record.kind });
  }
  return { rows, brands };
}

module.exports = { modelView, directory, position, searchModels };

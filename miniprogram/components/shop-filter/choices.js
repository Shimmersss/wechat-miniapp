const { GRADE_OPTIONS } = require('../../constants/status');
const { PRICE_RANGES, BATTERY_OPTIONS, tagsFor, showBattery } = require('../../utils/shop-filter');
const { money } = require('../../utils/format');

const FIELDS = [
  ['storage', '存储容量'], ['color', '机身颜色'], ['grade', '成色'], ['batteryMin', '电池健康']
];
const CONDITIONS = [{ value: '', label: '不限' }, { value: 'used', label: '二手' }, { value: 'new', label: '全新' }];

function rank(field, value) {
  if (field === 'grade') {
    const index = GRADE_OPTIONS.indexOf(value);
    return index < 0 ? Infinity : index;
  }
  if (field === 'storage') {
    const match = value.match(/^(\d+(?:\.\d+)?)\s*([gt])b?$/i);
    if (match) return Number(match[1]) * (match[2].toUpperCase() === 'T' ? 1024 : 1);
  }
  return 0;
}

function scopeLabel(draft, names) {
  const scope = tagsFor(draft, names).filter(t => ['brand','category','brandKey','modelId'].includes(t.key));
  return scope.map(t => t.label).join(' · ');
}

// 面板打开时记录可选值，重新点选后仅更新数字，防止选项在指尖下突然换位。
function choices(preview, draft, previous = []) {
  const values = preview?.values || {};
  const groups = [], clear = preview?.clear || {};
  const conditions = CONDITIONS.map(option => ({ ...option, count: option.value
    ? values.condition?.find(row => row.value === option.value)?.count || 0 : clear.condition || 0 }));
  for (const [field, title] of FIELDS) {
    let options;
    if (field === 'batteryMin') {
      if (!showBattery(draft) || (!preview?.hasBattery && !draft.batteryMin)) continue;
      options = BATTERY_OPTIONS.slice(1).map((item, i) => ({ ...item, count: preview?.batteryCounts[i] || 0 }));
    } else {
      const rows = values[field] || [];
      const kept = previous.find(g => g.field === field)?.options || [];
      const positions = new Map(kept.map((item, i) => [item.value, i]));
      options = rows.map(({value, count}) => ({ value, label: value, count }))
        .sort((a, b) => (positions.get(a.value) ?? Infinity) - (positions.get(b.value) ?? Infinity)
          || rank(field, a.value) - rank(field, b.value));
    }
    if (draft[field] && !options.some(item => item.value === draft[field])) {
      const label = field === 'batteryMin' ? '≥ ' + draft[field] + '%' : draft[field];
      options.unshift({ value: draft[field], label, count: preview?.total || 0 });
    }
    if (options.length) groups.push({ field, title, options });
  }
  const counts = preview?.priceCounts || [], max = Math.max(...counts, 1);
  const bars = PRICE_RANGES.slice(1).map(({ min, max: end, label }, i) => ({
    min, max: end, label, count: counts[i] || 0,
    height: counts[i] ? Math.max(10, Math.round(counts[i] / max * 100)) : 0
  }));
  const titles = { condition: '新旧', price: '价格' };
  FIELDS.forEach(([key, title]) => { titles[key] = title; });
  const relax = preview?.total === 0 ? Object.entries(clear)
    .filter(([, n]) => n > 0).map(([field, count]) => ({ field, title: titles[field], count }))
    .sort((a, b) => b.count - a.count) : [];
  const floor = preview?.minPrice;
  const from = floor == null ? '' : '¥' + money(floor) + (floor === preview.maxPrice ? '' : ' 起');
  return { conditions, groups, bars, relax, from, previewTotal: preview?.total ?? null };
}

module.exports = { scopeLabel, choices };

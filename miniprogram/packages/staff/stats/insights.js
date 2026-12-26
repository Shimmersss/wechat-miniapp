const { today, offsetDay } = require('../../../utils/store-dates');
const { storeTime } = require('../../../utils/format');

const modes = [
  { key: 'day', label: '今日' }, { key: 'week', label: '本周' },
  { key: 'month', label: '本月' }, { key: 'custom', label: '自选' }
];
const dimensions = [
  { value: 'model', label: '型号' }, { value: 'staff', label: '员工' }, { value: 'store', label: '门店' }
];
const salesMetrics = [
  { key: 'amount', label: '净收', cash: true }, { key: 'qty', label: '台次', suffix: ' 台' },
  { key: 'refundAmount', label: '退款', cash: true }, { key: 'profit', label: '毛利', cash: true }
];
const trafficMetrics = [
  { key: 'uv', label: '访客 UV', suffix: ' 人' }, { key: 'pv', label: '浏览 PV', suffix: ' 次' }
];
const intervalLabels = { hour: '分时', day: '每日', week: '每周', month: '每月' };
const sections = [
  { key: 'sales', label: '销售' }, { key: 'visits', label: '访客' },
  { key: 'stock', label: '库存', permission: 'canInventory' },
  { key: 'repair', label: '维修', permission: 'canRepairStats' },
  { key: 'agent', label: '代理', permission: 'canAgent' }
];
const sources = [
  ['natural', '自然访问'], ['customer', '顾客分享'], ['peer', '同行分享'], ['agent', '代理分享'], ['unverified', '未核验']
];

function periods(end = today()) {
  const first = end.slice(0,8) + '01', last = offsetDay(first,-1);
  const weekDay = new Date(end + 'T00:00:00Z').getUTCDay() || 7;
  return [
    { id: 'day', label: '今天', from: end, to: end },
    { id: 'yesterday', label: '昨天', from: offsetDay(end,-1), to: offsetDay(end,-1) },
    { id: 'week', label: '本周', from: offsetDay(end,1-weekDay), to: end },
    { id: 'recent', label: '近 7 天', from: offsetDay(end,-6), to: end },
    { id: 'month', label: '本月', from: first, to: end },
    { id: 'previous', label: '上月', from: last.slice(0,8) + '01', to: last },
    { id: 'thirty', label: '近 30 天', from: offsetDay(end,-29), to: end },
    { id: 'quarter', label: '近 90 天', from: offsetDay(end,-89), to: end },
    { id: 'year', label: '今年', from: end.slice(0,5) + '01-01', to: end }
  ];
}

function dateLine({ from, to }, full = false) {
  const sameYear = from.slice(0,4) === to.slice(0,4);
  const short = d => d.slice(5).replace('-', '.');
  const format = d => !full && sameYear ? short(d) : d.replace(/-/g,'.');
  return format(from) + (from === to ? '' : ' – ' + (sameYear ? short(to) : format(to)));
}

function dateSummary({ comparison, from, to, asOf }, range) {
  const sameTime = comparison.through ? '同期' : '';
  const earlier = { day: '昨日', week: '上周', month: '上月', custom: '前一时段' }[range];
  return {
    rangeText: dateLine({ from, to }, true), asOfText: storeTime(asOf, 'HH:mm'),
    comparisonText: '较' + earlier + sameTime,
    comparedDates: dateLine(comparison, true) + (comparison.through ? ' ' + comparison.through : ' 全天'),
    today: storeTime(asOf, 'YYYY-MM-DD')
  };
}

function visitorSources(data) {
  return sources.map(([key,label]) => {
    const count = data.bySource[key] || 0;
    return { key, label, count, consults: data.consultBySource[key] ?? null,
      width: data.uv ? Math.min(100, 100 * count / data.uv) : 0 };
  });
}

function rank(rows, limit, dimension) {
  const max = Math.max(1, ...rows.map(row => Math.abs(row.amount)));
  const names = new Map();
  for (const row of rows) names.set(row.label, 1 + (names.get(row.label) || 0));
  return rows.slice(0,limit).map(x => ({
    ...x, label: dimension === 'staff' && names.get(x.label) > 1 ? x.label + ' · ' + x.key.slice(-5) : x.label,
    width: Math.abs(x.amount) * 100 / max
  }));
}

const hourText = h => (h < 10 ? '0' : '') + h;
function axis(row, grain) {
  if (grain === 'hour') return hourText(row.hour);
  if (grain === 'month') return Number(row.from.slice(5,7)) + '月';
  return row.from.slice(5).replace('-', '/');
}
function title(row, grain) {
  return grain === 'hour' ? hourText(row.hour) + ':00 – ' + hourText(row.hour + 1) + ':00' : dateLine(row);
}

// 正负值共用同一比例，零值不画柱。刻度只标实际区间，不将尚未发生的小时当作零交易。
function plot(rows, grain, metric, index) {
  const points = rows.map(row => row.upcoming ? 0 : row[metric.key]);
  const top = Math.max(0, ...points);
  const bottom = Math.min(0, ...points);
  const span = top - bottom || 1;
  const zero = 100 * Math.abs(bottom) / span;
  const available = rows.filter(x => !x.upcoming).length;
  if (!Number.isInteger(index) || index < 0 || index >= available) {
    index = Math.max(available - 1, 0);
    while (index && !points[index]) index--;
    if (!points[index]) index = Math.max(available - 1, 0);
  }
  const count = Math.min(rows.length, grain === 'hour' ? 6 : 4);
  const ticks = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.round((rows.length - 1) * i / Math.max(1, count - 1));
    ticks.push({ index: idx, left: (idx + .5) * 100 / rows.length, label: axis(rows[idx], grain) });
  }
  const bars = rows.map((row,i) => {
    const value = points[i];
    return {
      i, value, label: title(row,grain), upcoming: !!row.upcoming, negative: value < 0,
      height: 100 * Math.abs(value) / span, offset: 100 * (Math.min(0,value) - bottom) / span
    };
  });
  return { bars, ticks, zero, index, available, empty: top === bottom, caption: intervalLabels[grain],
    metric, grouped: grain === 'month' || grain === 'week', dense: rows.length > 16 };
}

module.exports = {
  modes, periods, dimensions, sections, salesMetrics, trafficMetrics, dateLine, dateSummary, visitorSources, rank, plot
};

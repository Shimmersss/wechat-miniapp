// 以北京时间换日。纯日期用 UTC 做日历运算，不受手机所在时区或夏令时影响。
const { storeTime } = require('./format');
const DAY = 86400000;
const today = () => storeTime(Date.now(), 'YYYY-MM-DD');
const offsetDay = (day, delta) => new Date(Date.parse(day + 'T00:00:00Z') + delta * DAY).toISOString().slice(0, 10);

function ranges(end = today()) {
  const yesterday = offsetDay(end, -1);
  const first = end.slice(0, 8) + '01';
  const lastMonth = offsetDay(first, -1);
  return [
    { id: 'all', label: '不限', from: '', to: '' },
    { id: 'today', label: '今天', from: end, to: end },
    { id: 'yesterday', label: '昨天', from: yesterday, to: yesterday },
    { id: 'week', label: '近 7 天', from: offsetDay(end, -6), to: end },
    { id: 'month', label: '本月', from: first, to: end },
    { id: 'previous', label: '上月', from: lastMonth.slice(0, 8) + '01', to: lastMonth }
  ];
}

function rangeText({ from, to }, choices = ranges()) {
  const preset = choices.find(item => item.from === from && item.to === to);
  if (preset && preset.id !== 'all') return preset.label;
  if (!from && !to) return '全部日期';
  if (!to) return from + ' 起';
  if (!from) return '截至 ' + to;
  if (from === to) return from;
  return from + ' 至 ' + (from.slice(0, 4) === to.slice(0, 4) ? to.slice(5) : to);
}

module.exports = { today, offsetDay, ranges, rangeText };

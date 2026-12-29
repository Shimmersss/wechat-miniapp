const { isPhone } = require('../../../utils/validate');
const { storeTime } = require('../../../utils/format');

const blank = () => ({ content: '', phone: '', name: '', date: '', timeSlot: '' });
const questions = [
  { label: '机况细节', text: '这台设备的外观和使用情况怎么样？' },
  { label: '检测记录', text: '能否看看检测记录和维修情况？' },
  { label: '保修范围', text: '保修期限和范围是怎样的？' },
  { label: '到店试机', text: '可以到店试机吗？' }
];
const general = [
  { label: '选购建议', text: '想请门店根据预算推荐合适的设备。' },
  { label: '到店时间', text: '请问门店的营业时间和地址是什么？' },
  { label: '售后服务', text: '想了解购买后的售后服务。' }
];

function presets(unitId, content) {
  return (unitId ? questions : general).map(item => ({ ...item, selected: content.includes(item.text) }));
}

function calendar(options) {
  if (!options?.minDate || !options.maxDate || !Array.isArray(options.timeSlots) || !options.timeSlots.length)
    throw Error('暂时无法读取预约时段');
  const start = Date.parse(options.minDate + 'T00:00:00Z'), end = Date.parse(options.maxDate + 'T00:00:00Z');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw Error('预约日期范围无效');
  const result = [];
  for (let step = 0; step < 6 && start + step * 86400000 <= end; step++) {
    const date = new Date(start + step * 86400000);
    const label = ['今天', '明天', '后天'][step] || '周' + '日一二三四五六'[date.getUTCDay()];
    result.push({
      label, value: date.toISOString().slice(0, 10), day: date.getUTCMonth() + 1 + '/' + date.getUTCDate()
    });
  }
  return result;
}

function schedule(options) {
  const days = calendar(options);
  // 默认标签里的共同提示只显示一次，提交仍用服务端的完整时段原文。
  const labels = options.timeSlots;
  const shared = labels.every(value => /^.+（门店确认）$/.test(value));
  const slots = labels.map(value => ({ value, label: shared ? value.replace(/（门店确认）$/, '') : value }));
  return { options, days, slots, optionsError: '', slotNote: shared ? '北京时间 · 待门店确认' : '北京时间' };
}

function errors({ mode, form, options, unit, unitId }) {
  const alerts = {};
  if (unitId && !unit) alerts.unit = '请先刷新设备信息';
  if (mode === 'appointment') {
    if (!options) alerts.date = '暂时无法读取预约日期，请重试';
    else {
      if (!form.date || form.date < options.minDate || form.date > options.maxDate) alerts.date = '请选择可预约的日期';
      if (!options.timeSlots.includes(form.timeSlot)) alerts.timeSlot = '请选择希望到店的时段';
    }
  }
  if (mode !== 'consult' && !form.name.trim()) alerts.name = '请填写称呼';
  if (!isPhone(form.phone.trim())) alerts.phone = '请填写正确的 11 位手机号';
  if (mode === 'consult' && !form.content.trim()) alerts.content = '请写下想咨询的问题，或选择上方常见问题';
  if (mode === 'order' && (!unitId || unit?.priceType !== 'agent')) alerts.unit = '仅代理分享的设备可直接下单';
  return alerts;
}

function body(data, requestKey) {
  const { form, unitId, mode, unit } = data;
  return {
    requestKey, name: form.name.trim(), phone: form.phone.trim(), content: form.content.trim(),
    ...(unitId ? { unitId, contactVersion: unit.contactVersion } : {}),
    ...(mode === 'appointment' ? { date: form.date, timeSlot: form.timeSlot } : {})
  };
}

function outcome(record) {
  const order = record.kind === 'order';
  const booking = record.kind === 'appointment';
  const locked = record.agentOrder?.status === 'locked';
  return {
    id: record.id, shortNo: record.id.slice(-8).toUpperCase(),
    title: record.state === 'committed' ? '已找到上次提交' : booking ? '预约意向已提交' : order ? locked ? '设备已为你保留' : '订单已找到' : '咨询已提交',
    note: record.state === 'committed' ? '请打开原记录查看当前进度，无需重复提交。' : booking ? '请等门店联系你确认，再按约定时间到店。' : order
      ? locked ? '门店会联系你确认收款。到期未成交，设备将自动释放。' : '打开记录查看最新订单进度。'
      : '门店将通过预留的手机联系你。你也可以在我的记录里查看进度。',
    device: record.unit?.name || '', time: storeTime(record.createdAt),
    when: booking && record.date ? record.date + ' · ' + record.timeSlot : '',
    deadline: locked ? storeTime(record.agentOrder.lockExpiresAt) : '',
    sharePrice: record.agentOrder?.sharePrice
  };
}

module.exports = { blank, questions, general, presets, calendar, schedule, errors, body, outcome };

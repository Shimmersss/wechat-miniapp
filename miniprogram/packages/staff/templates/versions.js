// 以字段标识和每个渠道的快捷描述作为合并单位。顺序单独核对，不能因字段编辑覆盖别人的排序。
const { TYPE_LABELS, validateFields } = require('../../../utils/template');
const VISIBILITY = [
  { label: '仅内部', value: ['internal'] }, { label: '顾客', value: ['customer'] },
  { label: '同行', value: ['peer'] }, { label: '顾客与同行', value: ['customer','peer'] }
];
const attributeNames = {
  label: '名称', type: '类型', required: '必填', visibility: '可见范围', filterable: '参与筛选',
  options: '选项', allowCustom: '自定义', min: '最小值', max: '最大值', default: '默认值'
};
const channels = { customer: '顾客', peer: '同行' };
const order = model => model.fields.map(f => f.key);
const mapFields = model => new Map(model.fields.map(f => [f.key,f]));
const presetList = (model,key) => model.descriptionPresets?.[key] || [];
const equal = (a,b) => {
  if (Object.is(a,b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.prototype.hasOwnProperty.call(b,k) && equal(a[k],b[k]));
};
function visibility(values = []) {
  const choice = VISIBILITY.find(item => values.length === item.value.length && item.value.every(v => values.includes(v)));
  return choice?.label || '未设置';
}
function snapshot(detail) {
  return {
    fields: detail.fields, descriptionPresets: { customer: presetList(detail,'customer'), peer: presetList(detail,'peer') }
  };
}
function note(field) {
  const extras = [TYPE_LABELS[field.type], field.required ? '必填' : '选填', visibility(field.visibility)];
  if (field.type === 'select') extras.push(field.options.length + ' 个选项');
  return extras.join(' · ');
}
function format(key, value) {
  if (value === undefined || value === '') return '未设';
  if (key === 'visibility') return visibility(value);
  if (key === 'type') return TYPE_LABELS[value] || value;
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (Array.isArray(value)) return value.join(' / ') || '无';
  return String(value);
}
function diff(from,to) {
  const before = mapFields(from), after = mapFields(to);
  const rows = [];
  for (const [key,next] of after) {
    const prev = before.get(key);
    const exposure = next.visibility.filter(v => v !== 'internal' && !prev?.visibility.includes(v));
    if (!prev) {
      rows.push({ id: key, action: '新增', label: next.label, detail: note(next) +
        (next.type === 'select' ? ' · ' + next.options.join(' / ') : ''), exposure: exposure.length > 0 });
      continue;
    }
    const differences = Object.keys(attributeNames).filter(k => !equal(prev[k], next[k]));
    if (differences.length) rows.push({
      id: key, action: '修改', label: next.label, exposure: exposure.length > 0,
      detail: differences.map(k => attributeNames[k] + '从「' + format(k,prev[k]) + '」改为「' + format(k,next[k]) + '」').join('，')
    });
  }
  for (const [key,prev] of before) if (!after.has(key)) {
    rows.push({ id: key, action: '移除', label: prev.label, detail: note(prev) });
  }
  const original = order(from).filter(k => after.has(k)), current = order(to).filter(k => before.has(k));
  if (!equal(original,current)) {
    rows.push({ id: '#order', action: '排序', label: '字段顺序',
      detail: current.filter((k,i) => k !== original[i]).map(k => after.get(k).label + ' 移至第 ' + (order(to).indexOf(k)+1) + ' 位').join('，') });
  }
  for (const [channel,label] of Object.entries(channels)) {
    const a = presetList(from,channel), b = presetList(to,channel);
    if (!equal(a,b)) rows.push({ id:'#' + channel, action:'修改', label:label + '快捷描述',
      detail: '从「' + format('',a) + '」改为「' + format('',b) + '」' });
  }
  return rows;
}

function validate(model) {
  const fieldError = validateFields(model.fields);
  if (fieldError) return fieldError;
  for (const [key, audience] of Object.entries(channels)) {
    const list = presetList(model,key);
    if (list.length > 6 || list.some(text => !text.trim() || text.length > 200)) return audience + '快捷描述最多 6 句，每句最多 200 字';
  }
  return '';
}

// 两边只在现有字段上比较相对顺序。双方各自新加的字段按其最近的前项插入。
function weave(preferred,secondary,kept) {
  const keys = preferred.filter(key => kept.has(key));
  secondary.forEach((key, i) => {
    if (!kept.has(key) || keys.includes(key)) return;
    const anchor = secondary.slice(0,i).reverse().find(id => keys.includes(id));
    keys.splice(anchor ? keys.indexOf(anchor) + 1 : 0,0,key);
  });
  return keys;
}
function merge(base,local,remote,decisions = {}) {
  const conflicts = [], entries = new Map(), before = mapFields(base), own = mapFields(local), team = mapFields(remote);
  const keys = new Set([...before.keys(), ...own.keys(), ...team.keys()]);
  const decide = (id,label,was,left,right,describe) => {
    if (equal(left,right) || equal(was,right)) return left;
    if (equal(was,left)) return right;
    const choice = decisions[id] || '';
    conflicts.push({ id, label, choice, local: describe(left), remote: describe(right) });
    return choice === 'remote' ? right : left;
  };
  for (const key of keys) {
    const title = (before.get(key) || own.get(key) || team.get(key)).label;
    const show = field => {
      if (!field) return '已移除';
      const changes = Object.keys(attributeNames).filter(k => !equal(before.get(key)?.[k],field[k]))
        .map(k => attributeNames[k] + '「' + format(k,field[k]) + '」');
      return changes.join(' · ') || note(field);
    };
    const picked = decide('field_' + key,title,before.get(key),own.get(key),team.get(key),show);
    if (picked) entries.set(key,picked);
  }
  const shared = k => before.has(k) && own.has(k) && team.has(k) && entries.has(k);
  const baseKeys = order(base).filter(shared), mine = order(local).filter(shared), theirs = order(remote).filter(shared);
  const sequence = decide('order','字段顺序',baseKeys,mine,theirs,items => items.map(k => entries.get(k).label).join('、'));
  const preferLocal = equal(sequence,mine);
  const sorted = weave(order(preferLocal ? local : remote),order(preferLocal ? remote : local),entries);
  const descriptionPresets = {};
  for (const [key,label] of Object.entries(channels)) {
    descriptionPresets[key] = decide('presets_' + key,label + '快捷描述',
      presetList(base,key),presetList(local,key),presetList(remote,key),items => items.join(' / ') || '无');
  }
  const draft = { fields: sorted.map(key => entries.get(key)), descriptionPresets };
  return { draft, conflicts, unresolved: conflicts.filter(item => !item.choice).length, error: validate(draft) };
}
module.exports = { VISIBILITY, visibility, equal, note, snapshot, diff, validate, merge };

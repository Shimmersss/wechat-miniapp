const { money } = require('../../../utils/format');

const names = { cost:'采购成本', customerDesc:'顾客描述', peerDesc:'同行描述', internalNote:'内部备注', condition:'新旧状态' };
const categories = { conflict:'两边都改过', local:'保留我的', remote:'已更新', equal:'已一致' };
const fileIds = list => (list || []).map(x => x.fileId).join(',');
const empty = v => v == null || v === '';

function same(a, b, type) {
  if (type === 'image') return fileIds(a) === fileIds(b);
  if (empty(a) || empty(b)) return empty(a) && empty(b);
  if (type === 'money' || type === 'number') return Number(a) === Number(b);
  return a === b;
}
function describe(value, type, choices) {
  if (type === 'image') return value?.length ? value.length + ' 个文件' : '空相册';
  if (empty(value)) return '未填写';
  if (type === 'money') return '¥' + money(value);
  if (type === 'boolean') return value ? '是' : '否';
  if (type === 'condition') return choices.find(item => item.value === value)?.label || value;
  return String(value);
}

function albumFiles(files) {
  const first = files.findIndex(f => f.mediaType !== 'video');
  return files.map((file, index) => ({ ...file, cover: first === index }));
}

// 已被另一位员工移除的原图不重新挂回。保留对方新增的实拍，按本次顺序合入自有的新图。
// 超过九项时在编辑器中继续筛选，不默默丢弃任何一方的新增文件。
function combineAlbum(previous, latest) {
  const initial = new Set(previous.initial);
  const current = new Map(latest.files.map(f => [f.fileId, f]));
  const ordered = previous.files.filter(f => current.has(f.fileId) || !initial.has(f.fileId))
    .map(f => current.get(f.fileId) || f);
  const kept = new Set(ordered.map(f => f.fileId));
  return albumFiles([...ordered, ...latest.files.filter(f => !initial.has(f.fileId) && !kept.has(f.fileId))]);
}
const previews = (value, type) => type === 'image' ? (value || []).map(f => ({
  id: f.fileId, url: f.posterUrl || (f.mediaType !== 'video' && f.url) || '', video: f.mediaType === 'video'
})) : [];

// 明细只给页面呈现，真正可提交的数据始终来自刚取回的表单和原始输入。
function plan(previous, latest) {
  const entries = [];
  function field(label, type, old, mine, now, apply, { hidden = false, localChanged } = {}) {
    const local = localChanged ?? !same(mine, old, type);
    const changed = !same(old, now, type);
    if (!local && !changed) return;
    const state = !local ? 'remote' : same(mine, now, type) ? 'equal' : changed ? 'conflict' : 'local';
    const display = v => describe(v, type, latest.conditionOptions);
    const row = {
      label, state, badge: categories[state], hidden: hidden || type === 'money',
      choice: state === 'conflict' ? '' : state === 'local' ? 'mine' : 'now',
      old: display(old), mine: display(mine), now: display(now),
      minePhotos: previews(mine, type), nowPhotos: previews(now, type)
    };
    entries.push({ row, apply });
  }
  if (previous.kind !== latest.kind) throw Error('编辑内容已改变，请重新打开档案');
  if (latest.kind === 'price') {
    for (const [i, row] of latest.rows.entries()) {
      const before = previous.rows.find(b => b.key === row.key);
      if (!before) continue;
      field(row.label, 'money', before.old, before.value, row.old, draft => {
        draft.rows[i] = { ...row, value: before.value };
      });
    }
  } else if (latest.kind === 'media') {
    const combined = combineAlbum(previous, latest);
    field('实拍顺序', 'image', previous.initial.map(fileId => ({ fileId })), combined, latest.files,
      draft => { draft.files = combined; }, { localChanged: previous.initial.join(',') !== fileIds(previous.files) });
  } else {
    for (const [key, label] of Object.entries(names)) {
      if (latest[key] === undefined || previous[key] === undefined) continue;
      const value = previous.changes[key] ?? previous[key];
      const type = key === 'condition' ? 'condition' : key === 'cost' ? 'money' : 'text';
      field(label, type, previous[key], value, latest[key], draft => {
        draft.changes[key] = value;
      }, { hidden: key === 'internalNote' });
    }
    for (const f of latest.fields) {
      if (!previous.fields.some(old => old.key === f.key && old.type === f.type)) continue;
      const value = previous.values[f.key];
      field(f.label, f.type, previous.original[f.key], value, latest.original[f.key], draft => {
        draft.values[f.key] = value;
        draft.dirty.push(f.key);
      }, { hidden: f.visibility?.includes('internal') });
    }
  }
  const order = { conflict: 0, local: 1, remote: 2, equal: 3 };
  entries.sort((a,b) => order[a.row.state] - order[b.row.state]);
  const recheck = latest.kind === 'recheck';
  return {
    stats() {
      const rows = entries.map((e, i) => ({ ...e.row, id: i }));
      const remaining = rows.filter(r => !r.choice).length;
      const keeping = rows.filter(r => r.choice === 'mine').length;
      return { rows, remaining, keeping, recheck, album: latest.kind === 'media' };
    },
    choose(index, choice) {
      const row = entries[index]?.row;
      if (row?.state === 'conflict' && ['mine','now'].includes(choice)) row.choice = choice;
    },
    apply() {
      if (entries.some(e => !e.row.choice)) throw Error('请逐项选择要保留的内容');
      const draft = { ...latest, touched: false };
      if (draft.rows) draft.rows = latest.rows.slice();
      if (draft.fields) Object.assign(draft, { changes: {}, dirty: [], values: { ...latest.values } });
      for (const entry of entries) {
        if (entry.row.choice !== 'mine') continue;
        entry.apply(draft);
        draft.touched = true;
      }
      // 复检结论始终根据最新档案重新选择，不携带上次的通过或拒绝。
      if (recheck) draft.result = '';
      return draft;
    }
  };
}
module.exports = { plan, albumFiles };

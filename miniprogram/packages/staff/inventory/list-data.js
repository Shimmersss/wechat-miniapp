const { batchStatus, canPick, unitTail } = require('./selection');

// 只传列表、核对抽屉实际展示的字段。批号仅用来标注同批，渠道开关仅用到代理转发。
const fields = ['id', 'name', 'status', 'storage', 'ram', 'color', 'grade', 'battery', 'imeiMasked',
  'serialMasked', 'retail', 'cost', 'wholesale', 'ageDays', 'thumbUrl'];
function cardData(item, ordinal) {
  const card = { flags: { shareAgent: item.flags?.shareAgent === true } };
  for (const key of fields) {
    const value = item[key];
    if (value != null && value !== '') card[key] = value;
  }
  if (!item.imeiMasked && !item.serialMasked) card.tail = unitTail(item.id);
  if (item.condition === 'new') card.condition = 'new';
  if (item.lotId) card.sameLot = true;
  if (ordinal) card.ordinal = ordinal;
  return card;
}

// 仅保存本次查询中的编号、位置和可选性。滚动加载时只索引新页，不复制已加载的卡片。
function pageRows(rows, data, index = { positions: new Map(), eligible: 0 }) {
  const added = [];
  for (const item of rows) {
    if (index.positions.has(item.id)) continue;
    const eligible = data.picking && canPick(item, data.pickMode, data.excluded);
    index.positions.set(item.id, { position: index.positions.size, eligible });
    if (eligible) index.eligible++;
    added.push(cardData(item, data.picking && data.selected[item.id]));
  }
  return { added, index };
}

// 勾选时只查最多 100 个已选编号。点“选入”时再按实际卡片的顺序取设备。
function batchText(index, data, rows = data.selectedRows) {
  if (!data.picking) return '';
  let checked = 0;
  for (const item of rows) if (index.positions.get(item.id)?.eligible) checked++;
  return batchStatus(index.eligible, checked, rows.length, data.pick.limit).text;
}

function selectionPatch(index, data, state) {
  const { selectedRows: rows, selected } = state;
  const before = data.selectedRows;
  let patch = { ...state };
  // 逐台加选时保留原数组和索引。撤销到中间、删除、开关冲突时整体替换，清掉旧编号。
  if (before.length && rows.length > before.length && before.every((item, i) => rows[i] === item)
    && rows.slice(before.length).every(item => /^[a-f0-9-]{36}$/i.test(item.id))) {
    patch = { selectedCount: rows.length };
    for (let i = before.length; i < rows.length; i++) {
      patch['selectedRows[' + i + ']'] = rows[i];
      patch['selected.' + rows[i].id] = i + 1;
    }
  }
  // 卡片本身只依赖自己的序号，避免整列都订阅按编号查找的动态表达式。
  for (const { id } of before.concat(rows)) {
    if (data.selected[id] === selected[id]) continue;
    const entry = index.positions.get(id);
    if (entry) patch['list[' + entry.position + '].ordinal'] = selected[id] || 0;
  }
  return patch;
}

function sameFields(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}

function listPatch(before, added, reset) {
  if (reset && (before.length !== added.length || added.some((row, i) => before[i].id !== row.id)))
    return { list: added };
  const patch = {};
  added.forEach((item, i) => {
    if (!reset) {
      patch['list[' + (before.length + i) + ']'] = item;
      return;
    }
    // 返回原位置时仍按服务器最新结果逐项核对。权限裁剪导致字段消失时须替换整行。
    const old = before[i];
    // 取消勾选用 0 清掉序号，再次读取同一批未选设备时沿用这个空值。
    if (old.ordinal === 0 && !item.ordinal) item.ordinal = 0;
    const keys = Object.keys(item);
    const changed = keys.length !== Object.keys(old).length || keys.some(key =>
      !(key in old) || (key === 'flags' ? !sameFields(item.flags, old.flags) : key !== 'thumbUrl' && item[key] !== old[key]));
    if (changed) patch['list[' + i + ']'] = item;
    else if (item.thumbUrl !== old.thumbUrl) patch['list[' + i + '].thumbUrl'] = item.thumbUrl;
  });
  return patch;
}

module.exports = { pageRows, batchText, selectionPatch, listPatch, sameFields };

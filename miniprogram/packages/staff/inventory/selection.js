// 与收银单使用相同的编号尾号，同批无串码设备也可以逐台核对。
function unitTail(id) {
  return id.slice(-6).toUpperCase();
}

/** 只保存勾选顺序和核对设备所需的脱敏信息。切换筛选、翻页时保留其他结果里的选择。 */
function selectionItem({ id, name, ram, storage, color, identifierMode, imeiMasked, serialMasked, flags }) {
  return { id, name, ram, storage, color, identifierMode, imeiMasked, serialMasked, tail: unitTail(id), shareAgent: flags?.shareAgent === true };
}

function selectionState(rows) {
  const selected = {};
  rows.forEach(({ id }, i) => { selected[id] = i + 1; });
  return { selectedRows: rows, selected, selectedCount: rows.length };
}

// 只检索核对单上显示的内容，返回命中标记，保留原勾选顺序和序号。
function reviewSearch(rows, reviewQuery = '') {
  const result = { reviewQuery, reviewMatches: null, reviewFound: 0, removedTail: '' };
  const normalize = text => text.normalize('NFKC').toUpperCase();
  const words = normalize(reviewQuery).trim().split(/\s+/);
  if (!words[0]) return result;
  result.reviewMatches = {};
  for (const item of rows) {
    const text = normalize([item.name, item.ram, item.storage, item.color,
      item.imeiMasked || item.serialMasked, item.tail].join(' '));
    if (words.every(word => text.includes(word))) {
      result.reviewMatches[item.id] = true;
      result.reviewFound++;
    }
  }
  return result;
}

function available(rows, mode, excluded) {
  return rows.filter(item => (mode === 'label' || item.status === 'in_stock') && !excluded[item.id]);
}

function batchAction(rows, mode, excluded, selection, limit) {
  const items = available(rows, mode, excluded);
  const checked = items.filter(item => !!selection.selected[item.id]).length;
  const remaining = Math.max(0, limit - selection.selectedCount);
  const remove = checked > 0 && (!remaining || checked === items.length);
  const count = remove ? checked : Math.min(remaining, items.length - checked);
  return { items, remove, count, text: count ? (remove ? '取消勾选' : '选入') + ' ' + count + ' 台' : '' };
}

function toggleBatch(rows, batch) {
  const ids = new Set((batch.remove ? batch.items : rows).map(item => item.id));
  if (batch.remove) return rows.filter(item => !ids.has(item.id));
  const added = [];
  for (const item of batch.items) {
    if (added.length >= batch.count) break;
    if (ids.has(item.id)) continue;
    ids.add(item.id);
    added.push(selectionItem(item));
  }
  return rows.concat(added);
}

module.exports = { unitTail, selectionItem, selectionState, reviewSearch, available, batchAction, toggleBatch };

/** 只保存勾选顺序和核对设备所需的脱敏信息。切换筛选、翻页时保留其他结果里的选择。 */
function selectionItem({ id, name, storage, color, identifierMode, imeiMasked, serialMasked, flags }) {
  return { id, name, storage, color, identifierMode, imeiMasked, serialMasked, shareAgent: flags?.shareAgent === true };
}

function selectionState(rows) {
  const selected = {};
  rows.forEach(({ id }, i) => { selected[id] = i + 1; });
  return { selectedRows: rows, selected, selectedCount: rows.length };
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
  return { items, remove, count, text: count ? (remove ? '取消本页' : '选入') + ' ' + count + ' 台' : '' };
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

module.exports = { selectionItem, selectionState, available, batchAction, toggleBatch };

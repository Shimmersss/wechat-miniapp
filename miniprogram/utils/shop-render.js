// 顾客列表只传本次变动。每次仍以服务端的完整结果为准，不能凭库存版本跳过价格或排序核对。
function sameRow(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key]);
}

// 列表顺序或长度有变化时整段替换，wx:key 负责重用已有卡片。
// 仅对结构相同的卡片发字段路径。公开属性减少（如失效收藏）时整行替换，以便彻底撤下旧值。
function cards(prev, rows) {
  if (prev.length !== rows.length || rows.some((row, i) => row.id !== prev[i].id)) return { list: rows };
  const patch = {};
  rows.forEach((row, i) => {
    const old = prev[i], keys = Object.keys(row);
    const path = 'list[' + i + ']';
    if (keys.length !== Object.keys(old).length || keys.some(k => !Object.prototype.hasOwnProperty.call(old, k))) {
      patch[path] = row;
      return;
    }
    const changed = keys.filter(key => row[key] !== old[key]);
    if (changed.length > 4 || changed.some(k => !/^[a-z][A-Za-z0-9]*$/.test(k))) patch[path] = row;
    else for (const key of changed) patch[path + '.' + key] = row[key];
  });
  return patch;
}

// 仅用于卡片、海报、标签等扁平行和页面状态。翻页时 resultPatch 已给出 list[n]，不扫描历史页。
function render(page, update) {
  const patch = {};
  for (const key of Object.keys(update)) {
    const prev = page.data[key], value = update[key];
    if (value === prev) continue;
    if (key === 'list') Object.assign(patch, cards(prev, value));
    else if (Array.isArray(value) && Array.isArray(prev)) {
      if (prev.length !== value.length || !value.every((row, i) => sameRow(row, prev[i]))) patch[key] = value;
    } else if (!sameRow(prev, value)) patch[key] = value;
  }
  if (Object.keys(patch).length) page.setData(patch);
}

module.exports = { render };

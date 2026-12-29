// 记住已翻看的内容，返回详情或库存刷新时只发一次请求，最多复核服务端允许的 100 条。
const SIZE = 20;
function windowFor(currentPage, reset, keep) {
  if (!reset) return { page: currentPage + 1, pageSize: SIZE };
  return { page: 1, pageSize: keep ? SIZE * Math.max(1, Math.min(5, currentPage)) : SIZE };
}

// 只追加新卡片，避免翻页时把前面几页带签名的图片地址重新发给渲染层。
function resultPatch(previous, result, request, reset, rejectOverlap = false) {
  const seen = new Set(reset ? [] : previous.map(item => item.id));
  const rows = result.list.filter(item => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  const { page, pageSize } = request;
  const end = (page - 1) * pageSize + result.list.length;
  // 热度排序可在库存版本不变时移动设备。跨页重复意味着有别的卡片被挤出已读范围，
  // 普通去重会误报“已显示全部”。仅追加时要求复核，整窗读取绝不循环重试。
  if (rejectOverlap && !reset && (previous.length + rows.length !== end || end > result.total)) return null;
  const patch = { total: result.total, hasMore: end < result.total && result.list.length > 0,
    page: Math.max(1, Math.ceil(end / SIZE)) };
  if (reset) patch.list = rows;
  else rows.forEach((item, i) => { patch['list[' + (previous.length + i) + ']'] = item; });
  return patch;
}

function cardPatch(previous, result, request, reset) {
  return resultPatch(previous, result, request, reset, true);
}

module.exports = { windowFor, resultPatch, cardPatch };

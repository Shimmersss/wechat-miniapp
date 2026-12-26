// 记住已翻看的内容，返回详情或库存刷新时只发一次请求，最多复核服务端允许的 100 条。
const SIZE = 20;
function windowFor(currentPage, reset, keep) {
  if (!reset) return { page: currentPage + 1, pageSize: SIZE };
  return { page: 1, pageSize: keep ? SIZE * Math.max(1, Math.min(5, currentPage)) : SIZE };
}

// 只追加新卡片，避免翻页时把前面几页带签名的图片地址重新发给渲染层。
function resultPatch(previous, result, request, reset) {
  const seen = new Set(reset ? [] : previous.map(item => item.id));
  const rows = result.list.filter(item => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  const { page, pageSize } = request;
  const end = (page - 1) * pageSize + result.list.length;
  const patch = { total: result.total, hasMore: end < result.total && result.list.length > 0,
    page: Math.max(1, Math.ceil(end / SIZE)) };
  if (reset) patch.list = rows;
  else rows.forEach((item, i) => { patch['list[' + (previous.length + i) + ']'] = item; });
  return patch;
}

module.exports = { windowFor, resultPatch };

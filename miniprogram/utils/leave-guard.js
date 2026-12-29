/**
 * 微信的离页提醒只保留一条。上传期间暂时覆盖当前页的表单提示，
 * 结束后恢复该页最新的提示。后台页返回、被卸载或失去权限时不影响其他页面。
 */
const state = new WeakMap();
let visible = null;

function apply(page) {
  if (!page || page !== visible || !page.__authOk) return;
  const entry = state.get(page);
  if (!entry) return;
  const message = entry.busy || entry.draft;
  if (entry.applied === message) return;
  entry.applied = message;
  if (message) wx.enableAlertBeforeUnload?.({ message });
  else wx.disableAlertBeforeUnload?.();
}

function patch(page, value) {
  if (!page?.__authOk) return;
  const entry = state.get(page) || { draft: '', busy: '', applied: '' };
  Object.assign(entry, value);
  state.set(page, entry);
  apply(page);
}

function show(page) {
  visible = page;
  apply(page);
}

function hide(page) {
  if (page === visible) visible = null;
  const entry = state.get(page);
  if (entry) entry.applied = null;
}

function release(page) {
  if (page === visible) {
    if (state.get(page)?.applied) wx.disableAlertBeforeUnload?.();
    visible = null;
  }
  state.delete(page);
}

function draft(page, message) {
  patch(page, { draft: message || '' });
}

// 所有媒体上传共用一个前台队列。捕获发起页，不能在回调中改到新页面。
function uploading() {
  const source = visible;
  patch(source, { busy: '还有文件未上传完成，确定离开？' });
  return () => {
    if (source && state.has(source)) patch(source, { busy: '' });
  };
}
module.exports = { show, hide, release, draft, uploading };

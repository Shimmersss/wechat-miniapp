const theme = require('../../../utils/theme');
const { validId, tail } = require('./ledger');
const PAGE_SIZE = 20;

// 审核与代理订单共用筛选、翻页及返回后的恢复。保留最多五页，状态笔数来自同一次查询。
function adminList({ filters, placeholder, fetch, display }) {
  return {
    data: {
      placeholder, filters, status: filters[0].value, counts: {}, page: 0, total: null, list: [],
      loading: true, error: '', notice: '', dark: false, hasMore: false, draft: '', keyword: '',
      agentId: '', agentName: '', orderId: '', orderNo: ''
    },
    initList(query, fallback) {
      this.revision = 0;
      const status = filters.some(f => f.value === query.status) ? query.status : fallback;
      this.setData({ status, dark: theme.get() === 'dark' });
    },
    canLoad() { return this.__authOk && !this.data.saving && !this.data.editor; },
    onShow() {
      this.setData({ dark: theme.get() === 'dark' });
      if (this.canLoad()) return this.reload();
    },
    onHide() { this.cancelList(); },
    onUnload() { this.cancelList(); },
    cancelList() {
      this.revision++;
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    },
    onPullDownRefresh() {
      return (this.canLoad() ? this.reload() : Promise.resolve()).finally(() => wx.stopPullDownRefresh());
    },
    onReachBottom() {
      if (this.canLoad() && this.data.hasMore && !this.data.loading && !this.data.error) return this.load(false);
    },
    onRetry() {
      if (this.canLoad() && !this.data.loading) return this.load(this.retryReset);
    },
    filterBy(changes) {
      if (!this.canLoad()) return;
      this.setData({ list: [], page: 0, hasMore: false, total: null, notice: '', ...changes });
      wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      return this.load(true);
    },
    onFilter(e) {
      const status = e.currentTarget.dataset.value;
      if (status !== this.data.status && filters.some(item => item.value === status)) return this.filterBy({ status });
    },
    onSearchInput(e) { this.setData({ draft: e.detail.value }); },
    onSearch() {
      wx.hideKeyboard();
      return this.filterBy({ keyword: this.data.draft.trim(), counts: {} });
    },
    onReset() {
      return this.filterBy({ keyword: '', draft: '', agentId: '', agentName: '', orderId: '', orderNo: '', counts: {} });
    },
    row(e) { return this.data.list.find(row => row.id === e.currentTarget.dataset.id); },
    async load(reset) {
      this.cancelList();
      this.retryReset = reset;
      const revision = this.revision;
      const { status, keyword, agentId, orderId } = this.data;
      if ((orderId && !validId(orderId)) || (agentId && !validId(agentId)))
        return this.setData({ error: '筛选编号无效，请清除筛选', loading: false });
      const page = reset ? 1 : this.data.page + 1;
      const pageSize = reset ? Math.min(100, Math.max(1, this.data.page) * PAGE_SIZE) : PAGE_SIZE;
      this.setData({ loading: true, error: '' });
      try {
        const result = await fetch({
          status: status || undefined, keyword: keyword || undefined,
          agentId: agentId || undefined, orderId: orderId || undefined, page, pageSize
        });
        if (revision !== this.revision || !this.__authOk) return;
        const counts = result.counts || {};
        const previous = reset ? [] : this.data.list;
        const seen = new Set(previous.map(row => row.id));
        const list = previous.concat(result.list.filter(row => !seen.has(row.id)).map(row => display(row, result)));
        this.setData({
          list, total: result.total, page: reset ? Math.max(1, Math.ceil(list.length / PAGE_SIZE)) : page,
          hasMore: result.list.length === pageSize && page * pageSize < result.total,
          counts: { ...counts, all: Object.values(counts).reduce((n, count) => n + count, 0) },
          agentName: result.agentName || (agentId ? tail(agentId) : '')
        });
        if (this.onLoaded) this.onLoaded(list, result);
      } catch (error) {
        if (revision === this.revision && this.__authOk) this.setData({ error: error.message || '暂时无法读取，请重试' });
      } finally { if (revision === this.revision && this.__authOk) this.setData({ loading: false }); }
    }
  };
}
module.exports = { adminList };

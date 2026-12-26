const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');

createPage({
  requireStaff: true,
  permission: [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW],
  data: {
    mode: 'sold', list: [], total: 0, page: 0, loading: false, error: '',
  },

  onLoad(query) {
    this.setData({ from: query.from || '', to: query.to || '', keyword: '' });
    if (!can(this.data.user, PERM.INVENTORY_VIEW)) {
      this.setData({ error: '无权限查看已售设备' });
      return;
    }
    return this.load();
  },
  onShow() { if (this.opened) return this.load(); },
  onUnload() { this.request = null; },
  onPullDownRefresh() { return this.load().finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() {
    const { list, total, loading, error } = this.data;
    if (list.length < total && !loading && !error) return this.load(false);
  },

  onMode(e) {
    const { mode } = e.currentTarget.dataset;
    if (mode === this.data.mode) return;
    this.setData({ mode });
    return this.load();
  },
  onInput(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }); },
  onClear() {
    this.setData({ from: '', to: '', keyword: '' });
    return this.load();
  },
  onReload() { return this.load(); },

  async load(reset = true) {
    if (reset) {
      const { from, to, keyword } = this.data;
      if (from && to && from > to) return this.$toast('开始日期不能晚于结束日期');
      this.filters = { from, to, keyword: keyword.trim() };
    }
    const request = this.request = {};
    if (!can(this.data.user, PERM.INVENTORY_VIEW)) return;
    const { mode, page } = this.data;
    this.setData({ loading: true, error: '', ...(reset ? { list: [], total: 0, summary: null } : {}) });
    try {
      const result = await api.sales.units({ ...this.filters, mode, page: reset ? 1 : page + 1 });
      if (this.request !== request) return;
      this.setData({ list: (reset ? [] : this.data.list).concat(result.list), total: result.total, summary: result.summary, page: result.page });
    } catch (error) {
      if (this.request === request) this.setData({ error: error.message });
    } finally {
      if (this.request === request) {
        this.setData({ loading: false });
        this.opened = true;
      }
    }
  },

  onSale(e) { this.$go(ROUTES.SALES_DETAIL, { id: e.currentTarget.dataset.id }); },
  onUnit(e) { this.$go(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id }); },
});

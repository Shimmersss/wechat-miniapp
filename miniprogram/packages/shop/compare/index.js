const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { comparison } = require('./table');

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults, list: [], loading: true, error: '', active: 0,
    rows: [], differences: [], onlyDifference: false
  },
  onLoad() {
    selection.attach(this);
    this.revision = 0;
    return this.load();
  },
  onShow() {
    live.show(this);
    selection.sync(this);
    if (this.returning) { this.returning = false; this.load(); }
  },
  onHide() { this.returning = true; live.hide(this); },
  onUnload() { this.revision++; live.hide(this); selection.detach(this); },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onShopIdentityChanged() { this.load(); },
  onSelectionUnavailable() { this.load(); },
  reset() {
    this.setData({ list: [], rows: [], differences: [], active: 0, onlyDifference: false });
  },
  async load() {
    live.stop(this);
    const revision = ++this.revision;
    const ids = selection.current().map(item => item.id);
    if (!ids.length || this.data.scoped) {
      this.reset();
      this.setData({ loading: false, error: '' });
      return;
    }
    this.setData({ loading: true, error: '' });
    try {
      const { list, stamp } = await api.shop.compare(ids);
      if (revision !== this.revision) return;
      selection.updateTray(list);
      const table = comparison(list);
      this.setData({ list, ...table, onlyDifference: table.active >= 2 && this.data.onlyDifference });
      live.watch(this, stamp, () => this.load());
    } catch (error) {
      if (revision !== this.revision) return;
      this.reset();
      this.setData({ error: error.message || '暂时无法获取对比信息' });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
  onRemove(e) {
    selection.remove(e.currentTarget.dataset.id);
    return this.load();
  },
  onClear() { selection.clear(); this.load(); },
  onDifference() {
    if (this.data.active > 1) this.setData({ onlyDifference: !this.data.onlyDifference });
  },
  onSelect(e) {
    const id = e.currentTarget.dataset.id;
    if (!this.data.loading && this.data.list.some(u => u.id === id && !u.unavailable)) this.$go(ROUTES.PRODUCT, { id });
  },
  onAdd() {
    const pages = getCurrentPages();
    const path = '/' + pages[pages.length - 2]?.route;
    if ([ROUTES.SEARCH, ROUTES.SHOP, ROUTES.FAVORITES].includes(path)) return this.$back();
    this.$go(ROUTES.SEARCH);
  },
  onShop() { this.$go(ROUTES.SHOP); }
});

const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { comparison } = require('./table');
const { money } = require('../../../utils/format');

function describe(unit) {
  if (unit.unavailable) return unit;
  const tag = [unit.storage || unit.ram, unit.color || unit.grade].filter(Boolean).join(' · ');
  const adjustment = unit.priceDifference;
  const delta = !adjustment ? '同价' : (adjustment < 0 ? '低 ¥' : '高 ¥') + money(Math.abs(adjustment));
  return { ...unit, tag, delta };
}

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults, list: [], loading: true, error: '', active: 0,
    rows: [], differences: [], onlyDifference: false, referenceId: ''
  },
  onLoad() {
    selection.attach(this);
    this.revision = 0;
    return this.load();
  },
  onShow() {
    live.show(this);
    const scoped = this.data.scoped;
    selection.sync(this);
    if (this.returning || scoped !== this.data.scoped) { this.returning = false; return this.load(); }
  },
  onHide() { this.revision++; this.returning = true; live.hide(this); },
  onUnload() { this.revision++; live.hide(this); selection.detach(this); },
  onReconnect() { return this.load(); },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  onShopIdentityChanged() {
    this.reset();
    this.revision++;
    if (!this._shopHidden) return this.load();
  },
  onSelectionUnavailable() { this.load(); },
  reset() {
    this.reference = '';
    this.setData({ list: [], rows: [], differences: [], active: 0, onlyDifference: false, referenceId: '' });
  },
  async load() {
    live.stop(this);
    const revision = ++this.revision;
    const favoriteRevision = this._favoriteRevision;
    const identity = selection.identity();
    const ids = selection.current().map(item => item.id);
    if (!ids.length || this.data.scoped) {
      this.reset();
      this.setData({ loading: false, error: '' });
      return;
    }
    this.setData({ loading: true, error: '' });
    try {
      const ref = ids.includes(this.reference) ? this.reference : undefined;
      const { list, stamp, referenceId } = await api.shop.compare(ids, ref);
      if (revision !== this.revision || identity !== selection.identity()) return;
      if (favoriteRevision !== this._favoriteRevision || selection.current().map(row => row.id).join() !== ids.join()) return this.load();
      if (ref !== referenceId) this.reference = '';
      selection.updateTray(list);
      const table = comparison(list);
      this.setData({ list: list.map(describe), ...table, referenceId: referenceId || '', onlyDifference: table.active >= 2 && this.data.onlyDifference });
      live.watch(this, stamp, () => this.load());
    } catch (error) {
      if (revision !== this.revision) return;
      this.reset();
      this.setData({ error: error.message || '暂时无法获取对比信息' });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
  onReference(e) {
    const id = e.currentTarget.dataset.id;
    if (this.data.active < 2 || this.data.scoped || !this.data.list.some(row => row.id === id && !row.unavailable)) return;
    if (this.data.referenceId === id && !this.data.loading) return;
    this.reference = id;
    return this.load();
  },
  onRemove(e) {
    selection.remove(e.currentTarget.dataset.id);
    return this.load();
  },
  onClear() { selection.clear(); return this.load(); },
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

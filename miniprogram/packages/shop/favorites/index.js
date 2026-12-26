const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { date, money } = require('../../../utils/format');
const { display } = require('../../../utils/product-info');

function present(unit) {
  const change = unit.priceDelta;
  const savedDate = date(unit.savedAt, 'YYYY-MM-DD');
  if (unit.unavailable) return { ...unit, savedDate };
  const spec = [unit.storage, unit.color, unit.grade, unit.battery != null && display('battery', unit.battery)].filter(Boolean).join(' · ');
  const delta = !change ? '' : (change < 0 ? '比收藏时低 ¥' : '比收藏时高 ¥') + money(Math.abs(change));
  return { ...unit, savedDate, spec, delta };
}

createPage({
  ...selection.methods,
  data: { ...selection.defaults, list: [], loading: true, error: '', page: 1, hasMore: false, total: 0 },
  onLoad() {
    this.revision = 0;
    selection.attach(this);
    return this.load(true);
  },
  onShow() {
    live.show(this);
    selection.sync(this);
    if (this.returning) {
      this.returning = false;
      this.load(true, true);
    }
  },
  onHide() { live.hide(this); this.returning = true; },
  onUnload() { this.revision++; selection.detach(this); live.hide(this); },
  onPullDownRefresh() { this.load(true).finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() { if (this.data.hasMore && !this.data.loading && !this.data.error) this.load(false); },
  onShopIdentityChanged() {
    this.setData({ list: [], total: 0, hasMore: false });
    if (this.establishing && this.data.user) return;
    this.revision++;
    live.stop(this);
    if (!this.data.user) this.setData({ loading: false, error: '登录状态已变化，请重新获取收藏' });
    else if (!this._shopHidden) this.load(true);
  },
  onFavoriteChanged({ unitId, active, favoriteCount }) {
    if (active || this._shopHidden) return;
    const list = this.data.list.filter(unit => unit.id !== unitId);
    this.setData({ list, total: favoriteCount, hasMore: list.length < favoriteCount });
    this.load(true, true);
  },
  onRetry() { return this.load(!this.data.list.length || this.retryReset, true); },
  async load(reset, keep = false) {
    const revision = ++this.revision;
    const lastStamp = this._watch?.stamp;
    live.stop(this);
    if (this.data.scoped) {
      this.setData({ list: [], total: 0, loading: false, error: '', hasMore: false });
      return;
    }
    const page = reset ? 1 : this.data.page + 1;
    const pages = reset && keep ? Math.min(5, this.data.page) : 1;
    this.setData({ loading: true, error: '' });
    try {
      this.establishing = !this.data.user;
      const result = await api.shop.favorites({ page, pageSize: 20 * pages });
      if (revision !== this.revision) return;
      if (!reset && lastStamp && lastStamp !== result.stamp) return this.load(true, true);
      const list = (reset ? [] : this.data.list).concat(result.list.map(present));
      this.setData({ list, page: reset ? pages : page, total: result.total, hasMore: list.length < result.total });
      live.watch(this, result.stamp, () => this.load(true, true));
    } catch (error) {
      if (revision !== this.revision) return;
      this.retryReset = reset;
      this.setData({ error: error.message || '收藏加载失败，请重试',
        ...(reset ? { list: [], hasMore: false, total: 0 } : {}) });
    } finally {
      if (revision === this.revision) {
        this.establishing = false;
        this.setData({ loading: false });
      }
    }
  },
  onUnit(e) {
    const id = e.currentTarget.dataset.id;
    if (this.data.list.some(u => u.id === id && !u.unavailable)) this.$go(ROUTES.PRODUCT, { id });
  },
  onShop() { this.$go(ROUTES.SHOP); }
});

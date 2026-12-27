const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { windowFor, cardPatch } = require('../../../utils/shop-page');
const { render } = require('../../../utils/shop-render');
const { storeTime, money } = require('../../../utils/format');
const { display } = require('../../../utils/product-info');
const { confirmSensitive } = require('../../../utils/confirm');

const modes = [
  { value: 'all', label: '全部' }, { value: 'available', label: '在售' },
  { value: 'reduced', label: '已降价' }, { value: 'unavailable', label: '暂不可售' }
];
const order = [
  { value: 'saved', label: '最近收藏' }, { value: 'drop', label: '降价最多' },
  { value: 'price_asc', label: '价格从低到高' }, { value: 'price_desc', label: '价格从高到低' }
];
const fresh = {
  input: '', keyword: '', mode: 'all', sort: 0, list: [], page: 1, hasMore: false,
  total: 0, favoriteCount: 0, counts: {}, loading: false, error: ''
};

function present(unit) {
  const savedDate = storeTime(unit.savedAt, 'YYYY-MM-DD');
  if (unit.unavailable) return { ...unit, savedDate };
  const spec = [[unit.ram, unit.storage].filter(Boolean).join('+'), unit.color,
    unit.condition === 'new' ? '全新' : unit.grade, unit.battery != null && display('battery', unit.battery)]
    .filter(Boolean).join(' · ');
  const delta = unit.priceDelta;
  return { ...unit, savedDate, spec, before: delta ? '收藏时 ¥' + money(unit.savedPrice) : '',
    change: delta ? (delta < 0 ? '降了 ¥' : '涨了 ¥') + money(Math.abs(delta)) : '' };
}

createPage({
  ...selection.methods,
  data: { ...selection.defaults, ...fresh, modes, order, loading: true },
  onLoad(query) {
    this.revision = 0;
    selection.attach(this);
    if (modes.some(item => item.value === query.mode)) this.setData({ mode: query.mode });
    return this.load(true);
  },
  onShow() {
    live.show(this);
    const scoped = this.data.scoped;
    selection.sync(this);
    if (this.returning || scoped !== this.data.scoped) {
      this.returning = false;
      return this.load(true, true);
    }
  },
  onHide() { clearTimeout(this.typing); this.revision++; live.hide(this); this.returning = true; },
  onUnload() { clearTimeout(this.typing); this.revision++; selection.detach(this); live.hide(this); },
  onReconnect() { if (this.data.user && !this.data.scoped) return this.load(true, true); },
  onPullDownRefresh() { return this.load(true).finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() { if (this.data.hasMore && !this.data.loading && !this.data.error) return this.load(false); },
  onShopIdentityChanged() {
    if (this.establishing && this.data.user) {
      this.establishing = false;
      return;
    }
    clearTimeout(this.typing);
    this._listStamp = null;
    this.revision++;
    live.stop(this);
    this.setData({ ...fresh });
    if (!this.data.user) this.setData({ error: '登录状态已变化，请重新获取收藏' });
    else if (!this._shopHidden) this.load(true);
  },
  onFavoriteChanged({ unitId, active }) {
    if (this._shopHidden) return;
    if (!active) this.setData({ list: this.data.list.filter(unit => unit.id !== unitId) });
    return this.load(true, true);
  },
  onRetry() { return this.load(!this.data.list.length || this.retryReset, true); },
  onInput(e) {
    clearTimeout(this.typing);
    live.stop(this);
    this.revision++;
    render(this, { input: e.detail.value, loading: true, error: '', list: [], page: 1, total: 0, counts: {}, hasMore: false });
    this.typing = setTimeout(() => this.onSearch(), 320);
  },
  onSearch() { return this.update({}); },
  onClearSearch() { return this.update({ input: '' }); },
  onClearAll() { return this.update({ input: '', mode: 'all', sort: 0 }); },
  onMode(e) {
    const { mode } = e.currentTarget.dataset;
    if (mode === this.data.mode || !modes.some(item => item.value === mode)) return;
    return this.update({ mode });
  },
  onOrder(e) {
    const sort = Number(e.detail.value);
    if (!order[sort] || sort === this.data.sort) return;
    return this.update({ sort });
  },
  update(patch) {
    render(this, { ...patch, list: [], page: 1, total: 0, hasMore: false });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    return this.load(true);
  },
  async load(reset, keep = false, throughPage = this.data.page) {
    clearTimeout(this.typing);
    const revision = ++this.revision;
    const lastStamp = this._listStamp;
    live.stop(this);
    if (this.data.scoped) {
      this.setData({ ...fresh });
      return;
    }
    const { mode, sort } = this.data;
    const keyword = this.data.input.trim();
    const range = windowFor(throughPage, reset, keep && keyword === this.data.keyword);
    render(this, { loading: true, error: '', keyword });
    try {
      this.establishing = !this.data.user;
      const result = await api.shop.favorites({ ...range, view: 'saved', mode, sort: order[sort].value, keyword });
      if (revision !== this.revision || this.data.scoped) return;
      if (!reset && lastStamp && lastStamp !== result.stamp) return this.load(true, true);
      const cards = cardPatch(this.data.list, { ...result, list: result.list.map(present) }, range, reset);
      if (!cards) return this.load(true, true, range.page);
      this._listStamp = result.stamp;
      render(this, { ...cards, counts: result.counts, favoriteCount: result.favoriteCount, loading: false });
      live.watch(this, result.stamp, () => this.load(true, true));
    } catch (error) {
      if (revision !== this.revision) return;
      this.retryReset = reset;
      this.setData({ loading: false, error: error.message || '收藏加载失败，请重试',
        ...(reset ? { list: [], hasMore: false, total: 0, counts: {} } : {}) });
    } finally {
      if (revision === this.revision) this.establishing = false;
    }
  },
  onUnit(e) {
    const id = e.currentTarget.dataset.id;
    if (this.data.list.some(u => u.id === id && !u.unavailable)) this.$go(ROUTES.PRODUCT, { id });
  },
  onContact(e) {
    const unitId = e.currentTarget.dataset.id;
    if (this.data.list.some(u => u.id === unitId && !u.unavailable)) this.$go(ROUTES.CONSULT, { unitId });
  },
  async onRemove(e) {
    if (this.confirming) return;
    const scope = selection.identity();
    const item = this.data.list.find(row => row.id === e.currentTarget.dataset.id);
    if (!item) return;
    this.confirming = true;
    try {
      const { confirmed } = await confirmSensitive({ title: '取消收藏？', confirmText: '移除',
        content: item.name + ' 将从收藏夹移除。再次收藏时，价格变化会从新的收藏价开始计算。' });
      if (confirmed && !this._shopHidden && scope === selection.identity()) await this.onFavorite(e);
    } finally { this.confirming = false; }
  },
  onShop() { this.$go(ROUTES.SHOP); }
});

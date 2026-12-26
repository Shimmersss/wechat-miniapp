const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const config = require('../../../config/index');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { windowFor, resultPatch } = require('../../../utils/shop-page');
const { EMPTY_FILTERS, toQuery } = require('../../../utils/shop-filter');

const decode = value => {
  try { return decodeURIComponent(value || ''); }
  catch (_) { return value || ''; }
};

function readHistory(key) {
  if (!key) return [];
  try {
    const history = wx.getStorageSync(key);
    return Array.isArray(history) ? history.filter(v => typeof v === 'string' && v.length <= 100).slice(0, 10) : [];
  } catch (_) { return []; }
}

function tagsFor(filters, names) {
  const tags = [];
  const tag = (key, label) => { if (label) tags.push({ key, label }); };
  if (filters.category) tag('category', names.category || filters.category);
  if (filters.brand) tag('brand', names.brand || filters.brand);
  if (filters.modelId) tag('modelId', filters.modelName || '已选型号');
  if (filters.condition) tag('condition', filters.condition === 'new' ? '全新' : '二手');
  tag('grade', filters.grade);
  if (filters.batteryMin) tag('batteryMin', '电池 ≥ ' + filters.batteryMin + '%');
  if (filters.priceMin !== '' || filters.priceMax !== '')
    tag('price', filters.priceMax !== '' ? '¥' + (filters.priceMin || '0') + ' 至 ' + filters.priceMax : '¥' + filters.priceMin + ' 起');
  return tags;
}

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults, input: '', keyword: '', history: [], filters: EMPTY_FILTERS, tags: [],
    list: [], page: 1, total: 0, hasMore: false, loading: true, error: '', filterVisible: false
  },
  onLoad(query) {
    selection.attach(this);
    this.revision = 0;
    this.scope = selection.identity();
    this.names = { category: decode(query.categoryName), brand: decode(query.brandName) };
    const keyword = decode(query.keyword).trim().slice(0, 100);
    const filters = { ...EMPTY_FILTERS, modelId: decode(query.modelId), modelName: decode(query.modelName),
      category: decode(query.category), brand: decode(query.brand),
      condition: ['used', 'new'].includes(query.condition) ? query.condition : '' };
    this.setData({ keyword, input: keyword, filters, tags: tagsFor(filters, this.names), history: readHistory(this.historyKey()) });
    return this.load(true);
  },
  onShow() {
    live.show(this);
    selection.sync(this);
    if (this.scope !== selection.identity()) return this.onShopIdentityChanged();
    if (this.returning) {
      this.returning = false;
      return this.load(true, true);
    }
  },
  onHide() {
    clearTimeout(this.typing);
    live.hide(this);
    this.returning = true;
    this.selectComponent('#search-filter')?.close();
  },
  onUnload() {
    clearTimeout(this.typing);
    selection.detach(this);
    live.hide(this);
    this.revision++;
  },
  onShopIdentityChanged() {
    clearTimeout(this.typing);
    this.scope = selection.identity();
    this.revision++;
    this.setData({ list: [], total: 0, hasMore: false, history: readHistory(this.historyKey()),
      input: '', keyword: '', filters: EMPTY_FILTERS, tags: [] });
    if (!this._shopHidden) return this.load(true);
  },
  onPullDownRefresh() { this.load(true).finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() { if (this.data.hasMore && !this.data.loading && !this.data.filterVisible && !this.data.error) this.load(false); },
  onSelectionUnavailable() { return this.load(true, true); },
  onRetry() { return this.load(this.retryReset); },
  async load(reset, keepPosition = false) {
    clearTimeout(this.typing);
    const oldStamp = this._watch?.stamp;
    live.stop(this);
    const revision = ++this.revision;
    const keyword = this.data.input.trim();
    const window = windowFor(this.data.page, reset, keepPosition && this.data.keyword === keyword);
    const clear = reset && (!keepPosition || this.data.keyword !== keyword);
    this.setData({ loading: true, error: '', keyword, ...(clear ? { list: [], total: 0, hasMore: false } : {}) });
    try {
      const result = await api.shop.units({ ...toQuery(this.data.filters), keyword, ...window });
      if (revision !== this.revision || this.scope !== selection.identity()) return;
      if (!reset && oldStamp && oldStamp !== result.stamp) return this.load(true, true);
      live.watch(this, result.stamp, () => this.load(true, true));
      this.setData(resultPatch(this.data.list, result, window, reset));
    } catch (error) {
      if (revision !== this.revision) return;
      this.retryReset = reset;
      this.setData({ error: error.message || '未能读取现货', ...(reset ? { list: [], total: 0, hasMore: false } : {}) });
    } finally { if (revision === this.revision) this.setData({ loading: false }); }
  },
  onInput(e) {
    clearTimeout(this.typing);
    live.stop(this);
    this.revision++;
    this.setData({ input: e.detail.value, loading: true, error: '' });
    this.typing = setTimeout(() => this.load(true), 320);
  },
  onSearch() {
    wx.hideKeyboard();
    const keyword = this.data.input.trim();
    this.saveHistory(keyword);
    if (keyword === this.data.keyword && !this.data.error && !this.data.loading) return;
    return this.load(true);
  },
  onClearInput() { this.setData({ input: '' }); return this.load(true); },
  onHistoryTap(e) {
    const keyword = e.currentTarget.dataset.value;
    this.setData({ input: keyword });
    return this.onSearch();
  },
  historyKey() {
    if (this.data.scoped) return '';
    return [config.storageKeys.searchHistory, config.gatewayBaseUrl, this.data.user?.id || 'guest', this.data.user?.role || 'guest'].join(':');
  },
  saveHistory(keyword) {
    const key = this.historyKey();
    if (!keyword || !key) return;
    const history = [keyword, ...this.data.history.filter(value => value !== keyword)].slice(0, 10);
    this.setData({ history });
    try { wx.setStorageSync(key, history); } catch (_) { /* 历史只用于方便再次查找。 */ }
  },
  onClearHistory() {
    this.setData({ history: [] });
    const key = this.historyKey();
    try { if (key) wx.removeStorageSync(key); } catch (_) { /* 本次页面已清空。 */ }
  },
  onFilterOverlay(e) {
    this.setData({ filterVisible: e.detail.open });
    if (e.detail.open) wx.hideKeyboard();
  },
  setFilters(filters) {
    this.setData({ filters, tags: tagsFor(filters, this.names) });
    return this.load(true);
  },
  onFilterChange(e) { return this.setFilters(e.detail); },
  onRemoveTag(e) {
    const { key } = e.currentTarget.dataset;
    const filters = { ...this.data.filters };
    if (key === 'price') filters.priceMin = filters.priceMax = '';
    else {
      filters[key] = '';
      if (key === 'modelId') filters.modelName = '';
    }
    return this.setFilters(filters);
  },
  onResetFilter() { return this.setFilters({ ...EMPTY_FILTERS }); },
  onResetAll() { this.setData({ input: '' }); return this.onResetFilter(); },
  onUnitSelect(e) {
    this.saveHistory(this.data.keyword);
    this.$go(ROUTES.PRODUCT, { id: e.detail.id });
  }
});

const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const config = require('../../../config/index');
const discover = require('./discovery');
const { safe } = require('./saved');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { windowFor, resultPatch } = require('../../../utils/shop-page');
const { EMPTY_FILTERS, toQuery, tagsFor, removeTag } = require('../../../utils/shop-filter');

const decode = value => {
  try { return decodeURIComponent(value || ''); }
  catch (_) { return value || ''; }
};

function readHistory(key) {
  if (!key) return [];
  try {
    const history = wx.getStorageSync(key);
    return Array.isArray(history) ? history.filter(v => safe(v)).slice(0, 10) : [];
  } catch (_) { return []; }
}

createPage({
  ...selection.methods, ...discover.methods,
  data: {
    ...discover.empty, stored:[], managing:false, canBookmark:false, bookmarked:false, restoreText:'',
    ...selection.defaults, names: {}, input: '', keyword: '', history: [], filters: EMPTY_FILTERS, tags: [],
    list: [], page: 1, total: 0, hasMore: false, loading: true, error: '', filterVisible: false
  },
  onLoad(query) {
    selection.attach(this);
    this.revision = 0;
    this.scope = selection.identity();
    const names = { category: decode(query.categoryName), brand: decode(query.brandName) };
    const keyword = decode(query.keyword).trim().slice(0, 100);
    const filters = { ...EMPTY_FILTERS, modelId: decode(query.modelId), modelName: decode(query.modelName), modelCategory: decode(query.modelCategory),
      category: decode(query.category), brand: decode(query.brand),
      condition: ['used', 'new'].includes(query.condition) ? query.condition : '' };
    this.setData({ keyword, input: keyword, filters, names, tags: tagsFor(filters, names), history: readHistory(this.historyKey()) });
    this.readSaved();
    return this.load(true);
  },
  onShow() {
    live.show(this);
    selection.sync(this);
    if (this.scope !== selection.identity()) return this.onShopIdentityChanged();
    if (this.returning) {
      this.returning = false;
      this.readSaved();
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
    this.selectComponent('#search-filter')?.close();
    clearTimeout(this.typing);
    this.scope = selection.identity();
    this.revision++;
    this.resetIdeas();
    this.setData({ list: [], total: 0, hasMore: false, history: readHistory(this.historyKey()),
      input: '', keyword: '', names: {}, filters: EMPTY_FILTERS, tags: [] });
    this.readSaved();
    if (!this._shopHidden) return this.load(true);
  },
  onReconnect() { return this.load(true, true); },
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
    if (reset) this.refreshBookmark();
    this.setData({ loading: true, error: '', keyword, ...(clear ? { ...discover.empty, list: [], total: 0, hasMore: false } : {}) });
    try {
      const result = await api.shop.units({ view: 'cards', ...toQuery(this.data.filters), keyword, ...window });
      if (revision !== this.revision || this.scope !== selection.identity()) return;
      if (!reset && oldStamp && oldStamp !== result.stamp) return this.load(true, true);
      if (this.data.filterVisible && oldStamp !== result.stamp) this.selectComponent('#search-filter')?.onRefreshStock();
      live.watch(this, result.stamp, () => this.load(true, true));
      this.setData(resultPatch(this.data.list, result, window, reset));
      if (reset) return this.discover(revision);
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
    this.resetIdeas();
    const input = e.detail.value;
    this.setData({ input, loading: true, error: '',
      ...(input.trim() === this.data.keyword ? {} : { list: [], total: 0, hasMore: false }) });
    this.typing = setTimeout(() => this.load(true), 320);
  },
  onSearch() {
    wx.hideKeyboard();
    const keyword = this.data.input.trim();
    this.saveHistory(keyword);
    if (keyword === this.data.keyword && !this.data.error && !this.data.loading) return;
    return this.load(true);
  },
  onClearInput() { this.resetIdeas(); this.setData({ input: '' }); return this.load(true); },
  onHistoryTap(e) {
    const keyword = e.currentTarget.dataset.value;
    if (!this.historyKey() || !safe(keyword)) return;
    this.resetIdeas();
    this.setData({ input: keyword });
    return this.onSearch();
  },
  historyKey() {
    if (this.data.scoped || this.scope !== selection.identity()) return '';
    return [config.storageKeys.searchHistory, config.gatewayBaseUrl, this.data.user?.id || 'guest', this.data.user?.role || 'guest'].join(':');
  },
  saveHistory(keyword) {
    const key = this.historyKey();
    if (!keyword || !key || !safe(keyword)) return;
    const history = [keyword, ...this.data.history.filter(value => value !== keyword)].slice(0, 10);
    this.setData({ history });
    try { wx.setStorageSync(key, history); } catch (_) { /* 历史只用于方便再次查找。 */ }
  },
  onClearHistory() {
    const key = this.historyKey();
    if (!key) return;
    try {
      wx.removeStorageSync(key);
      if (wx.getStorageSync(key)?.length) throw Error();
      this.setData({ history: [] });
    } catch (_) { this.$toast('未能清空记录，请重试'); }
  },
  onFilterOverlay(e) {
    this.setData({ filterVisible: e.detail.open });
    if (e.detail.open) wx.hideKeyboard();
  },
  setFilters(filters, keepQuery = false) {
    if (!keepQuery) this.resetIdeas();
    this.setData({ filters, tags: tagsFor(filters, this.data.names) });
    wx.pageScrollTo?.({ scrollTop: 0, duration: 140 });
    return this.load(true);
  },
  onFilterChange(e) { return this.setFilters(e.detail); },
  onRemoveTag(e) { return this.setFilters(removeTag(this.data.filters, e.currentTarget.dataset.key)); },
  onResetFilter() { return this.setFilters({ ...EMPTY_FILTERS }); },
  onResetAll() { this.setData({ input: '' }); return this.onResetFilter(); },
  onUnitSelect(e) {
    this.saveHistory(this.data.keyword);
    this.$go(ROUTES.PRODUCT, { id: e.detail.id });
  }
});

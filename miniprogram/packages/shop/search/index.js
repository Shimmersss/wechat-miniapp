const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const config = require('../../../config/index');
const discover = require('./discovery');
const { safe } = require('./saved');
const live = require('../../../utils/shop-live');
const selection = require('../../../utils/shop-selection');
const { windowFor, cardPatch } = require('../../../utils/shop-page');
const { render } = require('../../../utils/shop-render');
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
    ...selection.defaults, names: { category: '', brand: '' }, input: '', keyword: '', history: [], filters: EMPTY_FILTERS, tags: [],
    list: [], page: 1, total: 0, hasMore: false, loading: true, error: '', filterVisible: false
  },
  onLoad(query) {
    this.scope = selection.attach(this).key;
    this.revision = 0;
    const names = { category: decode(query.categoryName), brand: decode(query.brandName) };
    const keyword = decode(query.keyword).trim().slice(0, 100);
    const filters = { ...EMPTY_FILTERS, modelId: decode(query.modelId), modelName: decode(query.modelName), modelCategory: decode(query.modelCategory),
      category: decode(query.category), brand: decode(query.brand),
      condition: ['used', 'new'].includes(query.condition) ? query.condition : '' };
    render(this, { keyword, input: keyword, filters, names, tags: tagsFor(filters, names), history: readHistory(this.historyKey()) });
    this.readSaved();
    return this.load(true);
  },
  onShow() {
    live.show(this);
    if (this.scope !== selection.sync(this).key) return this.onShopIdentityChanged();
    if (this.returning) {
      this.returning = false;
      this.readSaved();
      return this.load(true, true);
    }
  },
  onHide() {
    clearTimeout(this.typing);
    this.revision++;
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
    this._listStamp = null;
    this.revision++;
    this.resetIdeas({ list: [], page: 1, total: 0, hasMore: false, history: readHistory(this.historyKey()),
      input: '', keyword: '', names: {}, filters: EMPTY_FILTERS, tags: [] });
    this.readSaved();
    if (!this._shopHidden) return this.load(true);
  },
  onReconnect() { return this.load(true, true); },
  onPullDownRefresh() { this.load(true).finally(() => wx.stopPullDownRefresh()); },
  onReachBottom() { if (this.data.hasMore && !this.data.loading && !this.data.filterVisible && !this.data.error) this.load(false); },
  onSelectionUnavailable() { return this.load(true, true); },
  onRetry() { return this.load(this.retryReset); },
  async load(reset, keepPosition = false, throughPage = this.data.page) {
    clearTimeout(this.typing);
    this.typing = null;
    // 请求失败会停止轮询，保留列表自身的版本，供翻页重试时核对。
    const oldStamp = this._listStamp;
    const favoriteRevision = this._favoriteRevision;
    live.stop(this);
    const revision = ++this.revision;
    const keyword = this.data.input.trim();
    const window = windowFor(throughPage, reset, keepPosition && this.data.keyword === keyword);
    const clear = reset && (!keepPosition || this.data.keyword !== keyword);
    // 上一轮已查到普通商城有货时，按预算逛可与本次无条件查询并行。首次直接进入、分享和空店仍先查列表。
    const budgets = reset && !keyword && !this.data.tags.length && !this.data.scoped && this.data.total > 0;
    render(this, { loading: true, error: '', keyword, ...(reset ? this.bookmark() : {}),
      ...(clear ? { ...discover.empty, list: [], page: 1, total: 0, hasMore: false } : {}) });
    try {
      const feed = api.shop.units({ view: 'cards', ...toQuery(this.data.filters), keyword, ...window });
      const facts = budgets ? api.shop.facets({}).catch(() => null) : null;
      const result = await feed;
      if (revision !== this.revision || this.scope !== selection.identity()) return;
      if (favoriteRevision !== this._favoriteRevision || (!reset && oldStamp && oldStamp !== result.stamp)) {
        if (!this._shopHidden) return this.load(true, true);
        return;
      }
      const cards = cardPatch(this.data.list, result, window, reset);
      if (!cards) return this.load(true, true, window.page);
      this._listStamp = result.stamp;
      if (this.data.filterVisible && oldStamp !== result.stamp) this.selectComponent('#search-filter')?.onRefreshStock();
      live.watch(this, result.stamp, () => this.load(true, true));
      render(this, { ...cards, loading: false });
      if (reset) return this.discover(revision, facts);
    } catch (error) {
      if (revision !== this.revision) return;
      this.retryReset = reset;
      this.setData({ loading: false, error: error.message || '未能读取现货', ...(reset ? { list: [], total: 0, hasMore: false } : {}) });
    }
  },
  onInput(e) {
    clearTimeout(this.typing);
    live.stop(this);
    this.revision++;
    const input = e.detail.value;
    this.resetIdeas({ input, loading: true, error: '',
      ...(input.trim() === this.data.keyword ? {} : { list: [], page: 1, total: 0, hasMore: false }) });
    this.typing = setTimeout(() => this.load(true), 320);
  },
  onSearch() {
    wx.hideKeyboard();
    const keyword = this.data.input.trim();
    this.saveHistory(keyword);
    if (keyword === this.data.keyword && !this.data.error && !this.typing) return;
    return this.load(true);
  },
  onClearInput() { this.resetIdeas({ input: '' }); return this.load(true); },
  onHistoryTap(e) {
    const keyword = e.currentTarget.dataset.value;
    if (!this.historyKey() || !safe(keyword)) return;
    this.resetIdeas({ input: keyword });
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
    const patch = { filters, tags: tagsFor(filters, this.data.names) };
    if (keepQuery) render(this, patch);
    else this.resetIdeas(patch);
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

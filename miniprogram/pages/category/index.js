const { createPage } = require('../../utils/page');
const api = require('../../api/index');
const { ROUTES } = require('../../utils/router');
const { brandAssetsBaseUrl, backend } = require('../../config/index');
const live = require('../../utils/shop-live');
const selection = require('../../utils/shop-selection');
const { groupsFor } = require('./groups');

createPage({
  ...selection.methods,
  data: {
    ...selection.defaults, categories: [], groups: [], category: '', models: 0, total: 0,
    loading: true, error: '', condition: '',
    conditions: [{ value: '', label: '全部' }, { value: 'used', label: '二手' }, { value: 'new', label: '全新' }]
  },
  onLoad() { this.revision = 0; selection.attach(this, []); },
  onShow() {
    live.show(this);
    selection.sync(this);
    return this.load();
  },
  onHide() { live.hide(this); },
  onUnload() { this.revision++; selection.detach(this); live.hide(this); },
  onShopIdentityChanged() {
    this.revision++;
    this.setData({ categories: [], groups: [], models: 0, total: 0 });
    if (!this._shopHidden) this.load();
  },
  onReconnect() { return this.load(); },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  async load() {
    live.stop(this);
    const revision = ++this.revision, context = selection.identity();
    const changed = context !== this.context;
    this.context = context;
    this.setData({ loading: true, error: '', ...(changed ? { categories: [], groups: [], category: '', condition: '' } : {}) });
    try {
      const { categories, stamp } = await api.shop.categories({ withStamp: true });
      if (revision !== this.revision || context !== selection.identity()) return;
      const category = categories.some(c => c.value === this.data.category) ? this.data.category : '';
      this.setData({ categories: categories.map(({ value, label, total }) => ({ value, label, total })), category });
      this.catalog = categories;
      this.updateGroups();
      live.watch(this, stamp, () => this.load());
    } catch (e) {
      if (revision !== this.revision) return;
      this.catalog = [];
      this.setData({ error: e.message || '分类加载失败，请重试', categories: [], groups: [], models: 0, total: 0 });
    } finally { if (revision === this.revision) this.setData({ loading: false }); }
  },
  updateGroups() {
    this.setData(groupsFor(this.catalog || [], this.data.category, this.data.condition, brandAssetsBaseUrl, backend === 'vps'));
  },
  onCategoryTap(e) {
    this.setData({ category: e.currentTarget.dataset.value });
    this.updateGroups();
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  onConditionTap(e) {
    this.setData({ condition: e.currentTarget.dataset.value });
    this.updateGroups();
  },
  onIconError(e) {
    const { index, key, src } = e.currentTarget.dataset;
    const row = this.data.groups[index];
    if (!row || row.key !== key || !src || row.icon !== src) return;
    this.setData({ ['groups[' + index + '].icon']: src.endsWith('?format=webp') ? src.split('?')[0] : '' });
  },
  onSearch() { this.$go(ROUTES.SEARCH); },
  onGroup(e) {
    const group = this.data.groups[e.currentTarget.dataset.index];
    if (!group) return;
    this.$go(ROUTES.SEARCH, { category: group.category, categoryName: group.categoryName,
      brand: group.brand, brandName: group.name, condition: this.data.condition });
  },
  onModelTap(e) {
    const { id, name, category } = e.currentTarget.dataset;
    this.$go(ROUTES.SEARCH, { modelId: id, modelName: name, modelCategory: category, condition: this.data.condition });
  }
});

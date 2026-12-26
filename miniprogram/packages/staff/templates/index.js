const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const events = require('../../../utils/events');
const theme = require('../../../utils/theme');
const editor = require('./catalog-editor');

const targets = {
  purchase: 'purchase:model-selected', inventory: 'inventory:model-selected',
  repair: 'repair:model-selected', stocktake: 'stocktake:model-selected', loan: 'loan:model-selected'
};
const modeLabels = { imei: 'IMEI', serial: '序列号', serial_imei: '序列号与 IMEI' };
const EMPTY = { category: '', brand: '', series: '', keyword: '' };
function summary({ specs, series }) {
  const values = [specs?.storage?.join(' / '), specs?.ram?.length ? specs.ram.join(' / ') + ' 内存' : '',
    specs?.color?.length ? specs.color.length + ' 种颜色' : ''].filter(Boolean);
  return values.join(' · ') || series;
}
function decorate(item, previous, category) {
  return { ...item, specLine: summary(item), categoryName: category?.label || '',
    showGroup: !previous || previous.brand !== item.brand || previous.series !== item.series || previous.category !== item.category };
}

createPage({
  requireStaff: true,
  permission: [PERM.TEMPLATE_MANAGE, PERM.INBOUND, PERM.PURCHASE_MANAGE, PERM.ACCEPTANCE, PERM.INVENTORY_VIEW],
  data: {
    selecting: false, mayManage: false, dark: false, ...EMPTY, filters: [], categories: [],
    brands: [], seriesOptions: [], categoryInfo: null, activeBrand: null, brandAnchor: 'brand-all', modes: modeLabels,
    page: 0, total: 0, more: false, list: [], loading: false, searching: false, error: '',
    chooser: '', chooserText: '', chooserOptions: [],
    ...editor.initial()
  },
  ...editor.methods,
  onLoad(query) {
    const selecting = query.select === '1';
    const mayManage = can(this.data.user, PERM.TEMPLATE_MANAGE);
    if (!selecting && !mayManage) { this.$toast('无模板管理权限'); return this.$back(); }
    this.selectionEvent = targets[query.from] || 'inbound:model-selected';
    this.revision = this.optionsRevision = this.editRevision = this.visibility = 0;
    this.enabled = true;
    const category = query.category || (selecting ? '' : 'phone');
    this.setData({ selecting, mayManage, category });
    if (selecting) wx.setNavigationBarTitle?.({ title: '选择型号' });
    this.offPublish = events.on('catalog:published', id => {
      if (this.data.categoryInfo?.templateId === id) this.refreshNeeded = true;
    });
    return this.reload();
  },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    if (this.refreshNeeded) {
      this.refreshNeeded = false;
      return this.reload();
    }
  },
  onHide() { this.visibility++; },
  onUnload() {
    this.enabled = false;
    this.revision++;
    this.optionsRevision++;
    this.editRevision++;
    clearTimeout(this.searchTimer);
    this.offPublish?.();
  },
  onPullDownRefresh() {
    if (this.editing() || this.data.chooser) return wx.stopPullDownRefresh();
    return this.reload().finally(() => wx.stopPullDownRefresh());
  },
  onReachBottom() { return this.onMore(); },
  editing() {
    return this.data.saving || !!this.data.modelEditor || !!this.data.categoryEditor || this.data.profileLoading;
  },
  canEdit() { return this.enabled && this.__visible && !this.data.accessBlocked && this.data.mayManage; },
  reload(patch = {}) {
    clearTimeout(this.searchTimer);
    const revision = ++this.revision;
    this.setData({ ...patch, page: 0, total: 0, more: false, list: [], loading: true, error: '', searching: false,
      chooser: '', chooserText: '' });
    if (this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    return this.fetchModels(1, revision);
  },
  async fetchModels(page, revision) {
    const { category, brand, series, keyword, selecting } = this.data;
    const valid = () => revision === this.revision && this.enabled && !this.data.accessBlocked;
    this.setData({ loading: true, error: '' });
    try {
      const result = await api.template.library({ category, brand, series, keyword: keyword.trim(), page, pageSize: 30, manage: !selecting });
      if (!valid()) return;
      const filters = page === 1 ? result.categories : this.data.filters;
      const map = new Map(filters.map(item => [item.value, item]));
      const list = page === 1 ? [] : this.data.list.slice();
      const seen = new Set(list.map(item => item.id));
      const patch = {};
      if (page === 1) {
        const total = filters.reduce((n, item) => n + item.count, 0);
        const activeBrand = result.brands.find(b => b.brand === brand) || null;
        Object.assign(patch, {
          filters, categories: [{ value: '', label: '全部', count: total }, ...filters],
          categoryInfo: map.get(category) || null, brands: result.brands, seriesOptions: result.series, activeBrand,
          brandAnchor: activeBrand ? 'brand-' + result.brands.indexOf(activeBrand) : 'brand-all'
        });
        if ((brand && !activeBrand) || (series && !result.series.some(s => s.name === series))) {
          return this.reload({ brand: activeBrand?.brand || '', series: '' });
        }
      }
      for (const item of result.list) {
        if (seen.has(item.id)) continue;
        const card = decorate(item, list[list.length - 1], map.get(item.category));
        patch['list[' + list.length + ']'] = card;
        list.push(card);
        seen.add(item.id);
      }
      this.setData({ ...patch, page, total: result.total, more: page * result.pageSize < result.total && result.list.length > 0 });
    } catch (error) {
      if (!valid()) return;
      if (error.code === 404 && category) return this.reload({ ...EMPTY, keyword });
      this.setData({ error: error.message || '暂时无法加载型号' });
    } finally { if (valid()) this.setData({ loading: false, searching: false }); }
  },
  onMore() {
    if (!this.data.more || this.data.loading || this.data.searching || this.data.error || this.editing() || this.data.chooser) return;
    return this.fetchModels(this.data.page + 1, this.revision);
  },
  onRetry() { return this.data.page ? this.fetchModels(this.data.page + 1, this.revision) : this.reload(); },
  onKeywordInput(e) {
    clearTimeout(this.searchTimer);
    this.revision++;
    this.setData({ keyword: e.detail.value, searching: true, error: '', list: [], page: 0, more: false, total: 0 });
    this.searchTimer = setTimeout(() => this.reload(), 260);
  },
  onSearch() { wx.hideKeyboard(); return this.reload(); },
  onClearKeyword() { return this.reload({ keyword: '' }); },
  onAll() { return this.reload({ ...EMPTY, keyword: this.data.keyword, categoryInfo: null, activeBrand: null, brands: [] }); },
  onCategory(e) {
    const category = e.currentTarget.dataset.value;
    if (category === this.data.category || !this.data.categories.some(c => c.value === category)) return;
    return this.reload({ category, brand: '', series: '', categoryInfo: null, activeBrand: null, brands: [], seriesOptions: [] });
  },
  onBrand(e) {
    const brand = e.currentTarget.dataset.brand || '';
    if (brand === this.data.brand) return this.onDismissChooser();
    return this.reload({ brand, series: '', activeBrand: this.data.brands.find(b => b.brand === brand) || null, seriesOptions: [] });
  },
  showChooser(kind, text = '') {
    const searching = text.trim().toLowerCase();
    const list = kind === 'brand'
      ? this.data.brands.map(b => ({ value: b.brand, name: b.brandLabel, count: b.count }))
      : this.data.seriesOptions.map(s => ({ value: s.name, name: s.name, count: s.count }));
    const options = list.filter(s => !searching || (s.value + ' ' + s.name).toLowerCase().includes(searching));
    this.setData({ chooser: kind, chooserText: text,
      chooserOptions: [{ value: '', name: kind === 'brand' ? '全部品牌' : '全部系列' }, ...options] });
  },
  onChooser(e) { this.showChooser(e.currentTarget.dataset.kind); },
  onFilterOptions(e) { this.showChooser(this.data.chooser, e.detail.value); },
  onDismissChooser() { this.setData({ chooser: '', chooserText: '', chooserOptions: [] }); },
  onPickFilter(e) {
    const { value } = e.currentTarget.dataset;
    if (this.data.chooser === 'brand') return this.onBrand({ currentTarget: { dataset: { brand: value } } });
    return this.reload({ series: value });
  },
  onSelectModel(e) {
    if (this.editing() || this.data.chooser || this.data.searching || !this.enabled) return;
    const index = Number(e.currentTarget.dataset.index);
    const model = this.data.list[index];
    if (!model || model.id !== e.currentTarget.dataset.id) return;
    if (!this.data.selecting) return this.readProfile(model.id);
    if (this.sent || !this.__visible) return;
    this.sent = true;
    const { id, name, brand, brandLabel, series, templateId, category, identifierMode, specs } = model;
    events.emit(this.selectionEvent, { id, name, brand, brandLabel, series, templateId, category, identifierMode, specs });
    this.$back();
  },
  onTemplateTap() {
    const { categoryInfo } = this.data;
    if (categoryInfo?.templateId && this.canEdit()) this.$go(ROUTES.TEMPLATE_EDIT, { id: categoryInfo.templateId });
  },
  onBlockTouch() {}
});

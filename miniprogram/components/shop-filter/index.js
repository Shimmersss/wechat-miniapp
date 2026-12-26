/**
 * 首页排序筛选栏：排序、型号选择、筛选抽屉，以及成色 / 价格 / 电池三个下拉面板。
 * 所有条件先改草稿，点确定才生效；确定按钮上的台数由服务端按草稿统计。
 *
 * 属性：value  当前生效的筛选条件（见 utils/shop-filter.js 的 EMPTY_FILTERS）
 * 事件：change  detail 为生效后的完整条件
 *       overlay detail { open, full }：面板开合；full 表示全屏层，页面要把筛选栏层级提到搜索框之上
 * 方法：close() 收起所有面板
 */
const api = require('../../api/index');
const { CONDITION_TYPE, GRADE_OPTIONS } = require('../../constants/status');
const { EMPTY_FILTERS, PRICE_RANGES, BATTERY_OPTIONS, toQuery, priceError, filterCount, scopeCategory, showBattery } = require('../../utils/shop-filter');
const { findBrandEntry, brandRank } = require('../../constants/shop-brands');

Component({
  properties: {
    compact: { type: Boolean, value: false }, value: { type: Object, value: EMPTY_FILTERS },
    keyword: { type: String, value: '' }, dark: { type: Boolean, value: false }
  },

  data: {
    open: '', // grade | price | battery | drawer
    modelOpen: false,
    draft: EMPTY_FILTERS,
    previewTotal: null,
    count: 0,
    gradeOptions: GRADE_OPTIONS,
    priceRanges: PRICE_RANGES,
    batteryOptions: BATTERY_OPTIONS,
    conditionOptions: [{ value: '', label: '全部' }].concat(CONDITION_TYPE),
    categories: [], modelLoading: false, modelError: '',
    categoryIndex: 0,
    brandIndex: 0,
    modelDraft: { id: '', name: '' },
    showBattery: true
  },

  observers: {
    value(v) { this.setData({ count: filterCount(v), showBattery: showBattery(v) }); }
  },

  lifetimes: {
    detached() { this.modelRevision = (this.modelRevision || 0) + 1; this.cancelPreview(); }
  },
  methods: {
    cancelPreview() {
      clearTimeout(this.previewTimer);
      this.revision = (this.revision || 0) + 1;
    },
    close() {
      this.cancelPreview();
      this.modelRevision = (this.modelRevision || 0) + 1;
      this.setData({ open: '', modelOpen: false });
      this.notifyOverlay();
    },

    notifyOverlay() {
      const { open, modelOpen } = this.data;
      this.triggerEvent('overlay', { open: !!open || modelOpen, full: open === 'drawer' || modelOpen });
    },

    openPanel(open) {
      this.setData({ open, draft: { ...this.data.value } });
      this.notifyOverlay();
      this.preview();
    },

    onPanel(e) {
      const { panel } = e.currentTarget.dataset;
      if (this.data.open === panel) return this.close();
      return this.openPanel(panel);
    },

    onSort(e) {
      const { sort } = e.currentTarget.dataset;
      const current = this.data.value.sort;
      const next = sort === 'price' ? (current === 'price_asc' ? 'price_desc' : 'price_asc') : '';
      if (next === current) return;
      this.close();
      this.triggerEvent('change', { ...this.data.value, sort: next });
    },

    /** 单选项：再点一次取消 */
    onPick(e) {
      const { field, value } = e.currentTarget.dataset;
      this.setData({ [`draft.${field}`]: this.data.draft[field] === value ? '' : value });
      this.preview();
    },

    onPriceInput(e) {
      this.setData({ [`draft.${e.currentTarget.dataset.field}`]: e.detail.value.trim() });
      this.preview();
    },

    onPriceRange(e) {
      const { min, max } = e.currentTarget.dataset;
      this.setData({ 'draft.priceMin': min, 'draft.priceMax': max });
      this.preview();
    },

    /** 按当前草稿统计台数；连续点选时只保留最后一次结果 */
    preview() {
      this.cancelPreview();
      this.setData({ previewTotal: null });
      const revision = this.revision;
      this.previewTimer = setTimeout(async () => {
        const { draft } = this.data;
        if (priceError(draft.priceMin, draft.priceMax)) return this.setData({ previewTotal: null });
        try {
          const res = await api.shop.units({ ...toQuery(draft), keyword: this.data.keyword, page: 1, pageSize: 1, countOnly: true });
          if (revision === this.revision) this.setData({ previewTotal: res.total });
        } catch (e) {
          if (revision === this.revision) this.setData({ previewTotal: null });
        }
        return null;
      }, 200);
    },

    onReset() {
      const { open, value } = this.data;
      const keep = open === 'grade' ? { grade: '' } : open === 'price' ? { priceMin: '', priceMax: '' } : open === 'battery' ? { batteryMin: '' } : { modelId: '', modelName: '', condition: '', grade: '', batteryMin: '', priceMin: '', priceMax: '' };
      this.setData({ draft: { ...this.data.draft, ...keep, sort: value.sort, brand: value.brand, brandKey: value.brandKey, category: value.category } });
      this.preview();
    },

    onConfirm() {
      const { draft } = this.data;
      const error = priceError(draft.priceMin, draft.priceMax);
      if (error) return wx.showToast({ title: error, icon: 'none' });
      this.close();
      return this.triggerEvent('change', { ...draft });
    },

    // ---------- 选择型号 ----------

    async onOpenModel() {
      const revision = this.modelRevision = (this.modelRevision || 0) + 1;
      const fromDrawer = this.data.open === 'drawer';
      if (!fromDrawer) this.setData({ open: '', draft: { ...this.data.value } });
      this.setData({ modelOpen: true, categories: [], modelLoading: true, modelError: '',
        modelDraft: { id: this.data.draft.modelId, name: this.data.draft.modelName } });
      this.fromDrawer = fromDrawer;
      this.notifyOverlay();
      try {
        const categories = await api.shop.categories();
        if (revision !== this.modelRevision) return;
        this.setData({ categories, ...this.modelPosition(categories, this.data.draft) });
      } catch (e) {
        if (revision === this.modelRevision) this.setData({ modelError: e.message || '型号加载失败' });
      } finally { if (revision === this.modelRevision) this.setData({ modelLoading: false }); }
    },

    /** 首页已选入口时，型号弹层定位到对应分类和品牌 */
    modelPosition(categories, draft) {
      if (draft.modelId) {
        for (const [categoryIndex, category] of categories.entries()) {
          const brandIndex = category.brands.findIndex(b => b.series.some(s => s.models.some(m => m.id === draft.modelId)));
          if (brandIndex !== -1) return { categoryIndex, brandIndex };
        }
      }
      const category = scopeCategory(draft);
      const categoryIndex = Math.max(0, categories.findIndex((c) => c.value === category));
      const entry = draft.brandKey ? findBrandEntry(draft.brandKey) : null;
      const brands = (categories[categoryIndex] && categories[categoryIndex].brands) || [];
      const brandIndex = entry && entry.type === 'brand' ? Math.max(0, brands.findIndex((b) => brandRank(b.value, b.label) === brandRank(entry.names[0]))) : 0;
      return { categoryIndex, brandIndex };
    },

    onCategory(e) { this.setData({ categoryIndex: e.currentTarget.dataset.index, brandIndex: 0 }); },
    onBrand(e) { this.setData({ brandIndex: e.currentTarget.dataset.index }); },

    onModel(e) {
      const { id, name } = e.currentTarget.dataset;
      if (!id) return wx.showToast({ title: '该型号暂无现货', icon: 'none' });
      const same = this.data.modelDraft.id === id;
      return this.setData({ modelDraft: same ? { id: '', name: '' } : { id, name } });
    },

    onCloseModel() {
      this.modelRevision = (this.modelRevision || 0) + 1;
      this.setData({ modelOpen: false });
      this.notifyOverlay();
    },

    onResetModel() { this.setData({ modelDraft: { id: '', name: '' } }); },

    /** 选型号后清掉品牌和首页入口，避免两个条件互相矛盾 */
    onConfirmModel() {
      this.modelRevision = (this.modelRevision || 0) + 1;
      const { id, name } = this.data.modelDraft;
      const keep = this.data.draft;
      const draft = { ...keep, modelId: id, modelName: name, brand: id ? '' : keep.brand, brandKey: id ? '' : keep.brandKey, category: id ? '' : keep.category };
      this.setData({ draft, modelOpen: false });
      this.notifyOverlay();
      if (this.fromDrawer) return this.preview();
      return this.triggerEvent('change', draft);
    },

    noop() {}
  }
});

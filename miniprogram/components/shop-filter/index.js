/** 首页和搜索共用。外部 value 是已应用的条件，面板和型号选择器各保留一层可撤回的草稿。 */
const api = require('../../api/index');
const { identity } = require('../../utils/shop-selection');
const { EMPTY_FILTERS, filterCount, chooseModel, priceError, removeTag, toQuery } = require('../../utils/shop-filter');
const { directory, position, searchModels } = require('../../utils/shop-models');
const { choices, scopeLabel } = require('./choices');

const STEP = 36;

Component({
  properties: {
    value: { type: Object, value: EMPTY_FILTERS }, names: { type: Object, value: {} },
    keyword: { type: String, value: '' }, dark: { type: Boolean, value: false }
  },
  data: {
    open: false, modelOpen: false, count: 0, draft: EMPTY_FILTERS, scope: '',
    ...choices(null, EMPTY_FILTERS), expanded: {}, busy: false, warning: '', invalid: '',
    modelLoading: false, modelError: '', input: '', kind: '', brand: '', kinds: [], brands: [],
    models: [], matches: 0, picked: null, modelTop: 0, condition: ''
  },
  observers: {
    value(filters) { this.setData({ count: filterCount(filters) }); },
    keyword() { if (this.data.open) this.preview(); }
  },
  lifetimes: {
    detached() { this.cancelPreview(); this.cancelModels(); }
  },
  methods: {
    cancelPreview() {
      clearTimeout(this.previewTimer);
      this.revision = (this.revision || 0) + 1;
    },
    cancelModels() {
      this.modelRevision = (this.modelRevision || 0) + 1;
      this.catalog = this.results = null;
      this.modelScroll = 0;
    },
    close() {
      this.cancelPreview();
      this.cancelModels();
      if (!this.data.open && !this.data.modelOpen) return;
      this.setData({ open: false, modelOpen: false, draft: EMPTY_FILTERS, groups: [], models: [],
        kinds: [], brands: [], picked: null, ...choices(null, EMPTY_FILTERS), busy: false, invalid: '', warning: '', scope: '' });
      this.overlay();
    },
    overlay() {
      const open = this.data.open || this.data.modelOpen;
      this.triggerEvent('overlay', { open, full: open });
    },
    onMask() { return this.data.modelOpen ? this.onCloseModel() : this.close(); },
    onRelax() {
      const best = this.data.relax[0];
      if (!best) return;
      this.setData({ draft: removeTag(this.data.draft, best.field) });
      this.onConfirm();
    },
    onPanel() {
      this.context = identity();
      const draft = { ...this.data.value };
      this.setData({ open: true, draft, expanded: {}, ...choices(null, draft) });
      this.overlay();
      return this.preview(true);
    },
    onSort(e) {
      const current = this.data.value.sort;
      const next = e.currentTarget.dataset.sort === 'price' ? (current === 'price_asc' ? 'price_desc' : 'price_asc') : '';
      if (next === current) return;
      this.close();
      this.triggerEvent('change', { ...this.data.value, sort: next });
    },
    onPick(e) {
      const { field, value } = e.currentTarget.dataset;
      const draft = this.data.draft;
      this.setData({ draft: { ...draft, [field]: draft[field] === value ? '' : value } });
      this.preview();
    },
    onClearField(e) {
      this.setData({ draft: removeTag(this.data.draft, e.currentTarget.dataset.field) });
      this.preview();
    },
    onPriceInput(e) {
      this.setData({ ['draft.' + e.currentTarget.dataset.field]: e.detail.value.trim() });
      this.preview(false, 320);
    },
    onPriceRange(e) {
      const range = this.data.bars[e.currentTarget.dataset.index];
      if (!range) return;
      const { min, max } = range, { priceMin, priceMax } = this.data.draft;
      const clear = min === priceMin && max === priceMax;
      this.setData({ 'draft.priceMin': clear ? '' : min, 'draft.priceMax': clear ? '' : max });
      this.preview();
    },
    onExpand(e) {
      const { field } = e.currentTarget.dataset;
      this.setData({ ['expanded.' + field]: !this.data.expanded[field] });
    },
    onRetry() { return this.preview(true); },
    onRefreshStock() {
      if (this.data.open) this.preview(true);
      if (this.data.modelOpen) return this.loadModels(true);
    },
    preview(immediate = false, delay = 145) {
      this.cancelPreview();
      const { draft, keyword } = this.data, revision = this.revision;
      const invalid = priceError(draft.priceMin, draft.priceMax);
      this.setData({ busy: !invalid, invalid, warning: '', previewTotal: null, relax: [], from: '',
        scope: scopeLabel(draft, this.data.names) });
      if (invalid) return;
      const run = async () => {
        try {
          const result = await api.shop.facets({ ...toQuery(draft), keyword: keyword.trim() });
          if (revision !== this.revision) return;
          if (identity() !== this.context) return this.close();
          this.setData({ ...choices(result, draft, this.data.groups), busy: false });
        } catch (error) {
          if (revision !== this.revision) return;
          if (identity() !== this.context) return this.close();
          this.setData({ ...choices(null, draft), busy: false, warning: error.message || '暂时无法核对现货' });
        }
      };
      if (immediate) return run();
      this.previewTimer = setTimeout(run, delay);
    },
    onReset() {
      const draft = { ...EMPTY_FILTERS, sort: this.data.value.sort };
      this.setData({ draft, expanded: {} });
      return this.preview(true);
    },
    onConfirm() {
      const { draft, invalid } = this.data;
      if (invalid) return wx.showToast({ title: invalid, icon: 'none' });
      if (this.context !== identity()) return this.close();
      this.close();
      this.triggerEvent('change', { ...draft });
    },

    onOpenModel() {
      if (!this.data.open) this.context = identity();
      const draft = this.data.open ? this.data.draft : { ...this.data.value };
      const picked = draft.modelId ? { id: draft.modelId, name: draft.modelName, category: draft.modelCategory } : null;
      this.setData({ modelOpen: true, draft, picked, condition: draft.condition, input: '',
        kinds: [], brands: [], models: [], matches: 0, modelTop: 0 });
      this.overlay();
      return this.loadModels(false);
    },
    onRetryModels() { return this.loadModels(false); },
    async loadModels(preserve) {
      this.cancelModels();
      const revision = this.modelRevision;
      this.setData({ modelError: '', modelLoading: true });
      try {
        const categories = await api.shop.categories();
        if (revision !== this.modelRevision) return;
        if (this.context !== identity()) return this.close();
        this.catalog = directory(categories);
        const { kinds, rows } = this.catalog;
        const { draft, picked } = this.data;
        const selected = picked && rows.find(row => row.model.id === picked.id);
        const start = preserve && kinds.some(k => k.value === this.data.kind) ? {} : position(this.catalog, draft);
        this.setData({ kinds: kinds.map(({value,label}) => ({value,label})), ...start,
          picked: selected ? { id: selected.model.id, name: selected.model.name, category: selected.category } : null });
        this.updateModels();
      } catch (error) {
        if (revision === this.modelRevision) this.setData({ modelError: error.message || '型号加载失败', models: [], matches: 0 });
      } finally {
        if (revision === this.modelRevision) this.setData({ modelLoading: false });
      }
    },
    updateModels(patch = {}) {
      if (!this.catalog) return;
      const state = { ...this.data, ...patch };
      const { rows, brands } = searchModels(this.catalog, state);
      this.results = rows;
      this.setData({ ...patch, brands, models: rows.slice(0, STEP), matches: rows.length, modelTop: 0 });
    },
    onModelScroll(e) { this.modelScroll = e.detail.scrollTop; },
    resetModels(patch) {
      // 绑定值没变时 scroll-top 不会重新生效，先同步实际滚动位置。
      if (this.modelScroll) this.setData({ modelTop: this.modelScroll });
      this.modelScroll = 0;
      this.updateModels(patch);
    },
    onModelSearch(e) { this.resetModels({ input: e.detail.value }); },
    onClearSearch() { this.resetModels({ input: '' }); },
    onAllConditions() { this.resetModels({ condition: '', picked: null }); },
    onKind(e) { this.resetModels({ kind: e.currentTarget.dataset.value, brand: '', input: '' }); },
    onBrand(e) { this.resetModels({ brand: e.currentTarget.dataset.value }); },
    onMoreModels() {
      const start = this.data.models.length;
      if (!this.results || start >= this.results.length) return;
      const patch = {};
      this.results.slice(start, start + STEP).forEach((row, i) => { patch['models[' + (start + i) + ']'] = row; });
      this.setData(patch);
    },
    onModel(e) {
      const model = this.data.models[e.currentTarget.dataset.index];
      if (model) this.setData({ picked: this.data.picked?.id === model.id ? null : model });
    },
    onCloseModel() {
      this.cancelModels();
      this.setData({ modelOpen: false, models: [], kinds: [], brands: [], picked: null, input: '',
        ...(this.data.open ? {} : { draft: EMPTY_FILTERS }) });
      this.overlay();
    },
    onResetModel() {
      this.setData({ picked: null });
      return this.onConfirmModel();
    },
    onConfirmModel() {
      if (this.context !== identity()) return this.close();
      const { picked, condition } = this.data;
      const draft = chooseModel({ ...this.data.draft, condition }, picked);
      this.setData({ draft });
      this.onCloseModel();
      if (this.data.open) return this.preview(true);
      this.triggerEvent('change', draft);
    },
    noop() {}
  }
});

const { createPage } = require('../../../utils/page');
const { PERM } = require('../../../constants/roles');
const { ROUTES } = require('../../../utils/router');
const { STOCKTAKE_DEFAULT_SCOPE, STOCKTAKE_SCOPE } = require('../../../constants/status');
const { confirmSensitive } = require('../../../utils/confirm');
const pending = require('../../../utils/stocktake-pending');
const api = require('../../../api/index');
const events = require('../../../utils/events');
const common = require('./count-common');

const labels = { open: '进行中', todo: '待处理', closed: '已结束', cancelled: '已作废' };
const empty = {
  open: '暂无进行中的盘点', todo: '没有待处理的差异', closed: '还没有结盘记录', cancelled: '没有作废的盘点单'
};
const tabs = counts => Object.entries(labels).map(([key,label]) => ({ key, label, n: counts?.[key] }));
const options = (selected, counts) => STOCKTAKE_SCOPE.map(key => ({
  key, label: common.statusText(key), active: selected.includes(key), count: counts ? counts[key] || 0 : null
}));

createPage({
  requireStaff: true, permission: PERM.STOCKTAKE,
  data: {
    ...common.defaults(), board: true, state: 'open', tabs: tabs(), emptyText: empty.open,
    counts: null, mine: false, searchHint: '型号、发起人或盘点单号', categories: [], statusOptions: [],
    modelId: '', category: '', modelName: '', note: '', selected: [], preview: null, previewing: false, categoryError: ''
  },
  ...common.shared,
  onLoad(query) {
    this.scopeVersion = 0;
    this.setData({ state: Object.keys(labels).includes(query.bucket) ? query.bucket : 'open' });
    if (query.modelId) {
      let modelName;
      try { modelName = decodeURIComponent(query.modelName || '所选型号'); } catch (_) { modelName = '所选型号'; }
      this.initialModel = { id: query.modelId, name: modelName };
    }
    this.offModel = events.on('stocktake:model-selected', model => {
      const pages = getCurrentPages();
      if (pages[pages.length - 2] !== this || !this.__authOk || this.data.saving || this.data.panel !== 'setup') return;
      this.setData({ modelId: model.id, modelName: model.name, category: '', preview: null });
    });
  },
  onShow() {
    if (!this.allowed() || this.data.saving) return;
    if (this.readPending()) this.setData({ panel: '' });
    if (this.data.panel === 'setup') return this.refreshPreview();
    const first = this.initialModel;
    this.initialModel = null;
    return Promise.all([this.load(), first && this.setup(first)]);
  },
  onHide() { this.invalidate(); this.scopeVersion++; },
  onUnload() { this.invalidate(); this.scopeVersion++; this.offModel?.(); },
  async load(reset = true) {
    const revision = this.invalidate();
    const { state, mine, keyword } = this.data;
    const page = reset ? 1 : this.data.page + 1;
    this.setData({
      loading: true, finding: false, error: '', emptyText: empty[state],
      emptyHint: mine ? '取消“我发起的”可查看同事的盘点单' : state === 'open' ? '选择实际在店内的库存，扫码后自动保存进度。' : '',
      ...(reset ? { list: [], more: false, page: 0 } : {})
    });
    try {
      const res = await api.inventory.stocktakes({ view: 'work', bucket: state, mine: mine ? '1' : '0', keyword, page, pageSize: 20 });
      if (!this.current(revision)) return;
      const known = new Set(this.data.list.map(x => x.id));
      const chunk = res.list.filter(x => !known.has(x.id)).map(common.describe);
      this.setData({ list: this.data.list.concat(chunk), counts: res.counts, tabs: tabs(res.counts),
        total: res.total, page, more: page * res.pageSize < res.total });
    } catch (error) {
      if (this.current(revision)) this.setData({ error: error.message || '未能读取盘点单' });
    } finally { if (this.current(revision)) this.setData({ loading: false }); }
  },
  onOpen(e) {
    if (this.data.saving || this.data.panel) return;
    const item = this.data.list.find(row => row.id === e.currentTarget.dataset.id);
    if (item) this.$go(item.status === 'closed' ? ROUTES.STOCKTAKE_RESULT : ROUTES.STOCKTAKE_RUN, { id: item.id });
  },
  onNew() { return this.setup(); },
  setup(model) {
    if (!this.idle() || this.readPending()) return;
    this.setData({ panel: 'setup', selected: STOCKTAKE_DEFAULT_SCOPE.slice(), category: '',
      modelId: model?.id || '', modelName: model?.name || '', note: '', categoryError: '', issue: '', preview: null });
    return Promise.all([this.loadCategories(), this.refreshPreview()]);
  },
  async loadCategories() {
    this.setData({ categoryError: '' });
    try {
      const { list } = await api.template.categories();
      if (this.__authOk) this.setData({ categories: list.map(({ value, label }) => ({ value, label })) });
    } catch (error) { if (this.__authOk) this.setData({ categoryError: error.message }); }
  },
  onClose() {
    if (this.data.saving) return;
    this.scopeVersion++;
    this.setData({ panel: '', preview: null, issue: '' });
  },
  onChooseModel() {
    if (!this.idle()) return;
    this.$go(ROUTES.TEMPLATES, { select: '1', from: 'stocktake', category: this.data.category });
  },
  onCategory(e) {
    if (!this.idle()) return;
    this.setData({ category: e.currentTarget.dataset.value || '', modelName: '', modelId: '' });
    return this.refreshPreview();
  },
  onToggle(e) {
    if (!this.idle()) return;
    const { key } = e.currentTarget.dataset;
    const selected = this.data.selected.slice();
    if (!STOCKTAKE_SCOPE.includes(key)) return;
    if (selected.includes(key)) {
      if (selected.length === 1) return this.$toast('至少保留一种状态');
      selected.splice(selected.indexOf(key), 1);
    } else selected.push(key);
    this.setData({ selected });
    return this.refreshPreview();
  },
  onPreset(e) {
    if (!this.idle()) return;
    const presets = { all: STOCKTAKE_SCOPE, default: STOCKTAKE_DEFAULT_SCOPE, ready: ['in_stock'] };
    const values = presets[e.currentTarget.dataset.value];
    if (Array.isArray(values)) { this.setData({ selected: values.slice() }); return this.refreshPreview(); }
  },
  onNote(e) { if (this.idle()) this.setData({ note: e.detail.value }); },
  scope() {
    const { modelId, category, selected } = this.data;
    return { statuses: selected.slice(), ...(modelId ? { modelId } : category ? { category } : {}) };
  },
  async refreshPreview() {
    const version = ++this.scopeVersion;
    const scope = this.scope();
    this.setData({ preview: null, previewing: true, issue: '', statusOptions: options(scope.statuses) });
    try {
      const res = await api.inventory.previewStocktake(scope);
      if (this.__authOk && this.scopeVersion === version) this.setData({
        preview: res, statusOptions: options(scope.statuses, res.counts), modelName: res.modelName || ''
      });
    } catch (error) {
      if (this.__authOk && this.scopeVersion === version) this.setData({ issue: error.message || '无法核对应盘数量' });
    } finally { if (this.__authOk && this.scopeVersion === version) this.setData({ previewing: false }); }
  },
  async onStart() {
    const { preview, note, user, panel } = this.data;
    if (!this.idle() || panel !== 'setup' || !preview?.expectedCount || this.readPending()) return;
    const scope = this.scope();
    this.setData({ saving: true, issue: '' });
    try {
      const { confirmed } = await confirmSensitive({
        title: '开始盘点', confirmText: '开始',
        content: (preview.modelName || preview.categoryLabel || '全部型号') + ' · 应盘 ' + preview.expectedCount +
          ' 台。确认后保存应盘清单，同事可进入同一张单继续扫码。'
      });
      if (!confirmed || !this.__authOk || !this.__visible) return;
      const result = await pending.write(user, 'sessions.create', '', request =>
        api.inventory.startStocktake({ ...scope, note: note.trim(), scopeVersion: preview.scopeVersion, ...request }));
      if (!this.__authOk) return;
      this.setData({ panel: '', state: 'open', mine: false, keyword: '', search: '', note: '' });
      if (this.__visible) this.$go(ROUTES.STOCKTAKE_RUN, { id: result.sessionId });
    } catch (error) {
      if (!this.__authOk) return;
      if (this.readPending()) this.setData({ panel: '' }, () => wx.pageScrollTo({ scrollTop: 0, duration: 0 }));
      else this.setData({ issue: error.message, ...(Number(error.code) === 409 ? { preview: null } : {}) });
    } finally { if (this.__authOk) this.setData({ saving: false }); }
  }
});

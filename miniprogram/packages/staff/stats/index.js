const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { ROUTES } = require('../../../utils/router');
const { today } = require('../../../utils/store-dates');
const theme = require('../../../utils/theme');
const model = require('./insights');
// 微信按静态依赖裁剪上传包，直接展开 require(...) 会漏掉这三个模块及报表文件工具。
const plot = require('./plot');
const operations = require('./operations');
const delivery = require('./delivery');

function capabilities(user) {
  return {
    canRepair: can(user, [PERM.REPAIR_HANDLE, PERM.REPAIR_CASH, PERM.REPAIR_QUOTE]),
    canRepairStats: can(user, [PERM.STATS_VIEW, PERM.REPAIR_HANDLE, PERM.REPAIR_QUOTE, PERM.REPAIR_CASH]),
    canSalesUnits: can(user, [PERM.STATS_VIEW, PERM.SALES_CREATE, PERM.REFUND]),
    canInventory: can(user, PERM.INVENTORY_VIEW), canDashboard: can(user, PERM.DASHBOARD_VIEW),
    canExport: can(user, PERM.EXPORT), canAgent: can(user, [PERM.AGENT_SETTLE, PERM.AGENT_REVIEW])
  };
}
const reset = {
  overview: null, visits: null, graph: null, point: null, focus: '', comparison: null, compareOpen: false,
  ranks: [], rankError: '', switching: '', expanded: false, repair: null, agentReport: null, sectionError: '',
  sectionLoading: false, salesOpen: false, salesSummary: null, salesUnits: [], salesLoading: false, salesError: ''
};

createPage({
  requireStaff: true,
  permission: [PERM.STATS_VIEW, PERM.DASHBOARD_VIEW],
  data: {
    ...reset, section: 'sales', sections: [], modes: model.modes, range: 'day', rangeText: '',
    panel: '', today: '', from: '', to: '', draft: {}, presets: [], dark: false, loading: false, error: '',
    dimension: 'model', dimensions: model.dimensions, rankTotal: 0, grain: '', metrics: [], visitSources: [],
    inventoryNow: null, stockError: '', ageing: [], ageingDays: 31, ageChoices: [31,60,90],
    stockLoading: false, ageingTotal: 0, ageingPage: 0, ageingMore: false,
    agentRows: [], salesDay: '', salesPage: 0, salesTotal: 0,
    exportLoading: false, exporting: false, exportPending: null, exportError: '', exports: []
  },
  ...plot,
  ...operations,
  ...delivery,

  onLoad(query) {
    const caps = capabilities(this.data.user);
    const sections = model.sections.filter(s => !s.permission || caps[s.permission]);
    const section = sections.some(s => s.key === query.section) ? query.section : 'sales';
    const range = ['day','week','month'].includes(query.range) ? query.range : 'day';
    this.selected = { sales: 'amount', visits: 'uv' };
    this.setData({ ...caps, sections, section, dark: theme.get() === 'dark', today: today(), range });
    return this.load();
  },
  onHide() { this.away = true; this.gesture = null; },
  onShow() {
    this.setData({ dark: theme.get() === 'dark' });
    if (!this.away) return;
    this.away = false;
    if (this.data.panel === 'export') return this.loadExports();
    return this.refresh();
  },
  onUnload() {
    this.request = this.salesRequest = this.stockRequest = this.exportRequest = null;
    this.segmentRequest = this.rankRequest = this.gesture = null;
  },
  onReconnect() { if (!this.data.exporting && !this.data.panel) return this.refresh(); },
  onPullDownRefresh() {
    return this.refresh().finally(() => wx.stopPullDownRefresh());
  },
  refresh() {
    if (this.data.section === 'stock') return this.loadInventory(true);
    return Promise.all([this.load(true), this.data.salesOpen ? this.loadSalesDay(true) : null]);
  },
  period() {
    const { from, to } = this.data;
    return { from, to };
  },
  async load(keep = false) {
    const { range, dimension } = this.data;
    const request = this.request = {};
    this.rankRequest = this.segmentRequest = null;
    this.setData({
      ...(!keep ? reset : { switching: '', sectionLoading: false, sectionError: '' }), loading: true, error: ''
    });
    try {
      const result = await api.stats.insights({ ...(range === 'custom' ? this.period() : { range }), dimension });
      if (request !== this.request || !this.__authOk) return;
      const { overview, visits, from, to, comparison, breakdown, grain } = result;
      const samePeriod = keep && from === this.data.from && to === this.data.to;
      if (keep) {
        if (this.data.section !== 'repair') this.setData({ repair: null });
        if (this.data.section !== 'agent') this.setData({ agentReport: null, agentRows: [] });
      }
      this.report = result;
      this.ranking = breakdown.list;
      this.setData({
        from, to, overview, visits, comparison, grain, loading: false, rankTotal: breakdown.total,
        ranks: model.rank(this.ranking, keep && this.data.expanded ? this.ranking.length : 5, dimension),
        rankError: '', visitSources: model.visitorSources(visits),
        ...(!samePeriod ? { salesOpen: false } : {}), ...model.dateSummary(result, range)
      });
      this.updateChart(samePeriod && !this.data.focus);
      await this.loadSection(keep);
    } catch (e) {
      if (request === this.request && this.__authOk) this.setData({ loading: false, error: e.message || '读取经营统计失败' });
    }
  },
  onReload() { return this.load(true); },
  onSection(e) {
    const section = e.currentTarget.dataset.value;
    if (section === this.data.section || !this.data.sections.some(s => s.key === section)) return;
    this.setData({ section, sectionError: '', sectionLoading: false });
    this.segmentRequest = null;
    this.top();
    if (section === 'stock') return this.loadInventory(false);
    if ((!this.data.overview || this.data.today !== today()) && !this.data.loading) return this.load();
    if (!this.data.overview) return;
    this.updateChart();
    return this.loadSection();
  },
  onRangeTap(e) {
    const range = e.currentTarget.dataset.value;
    if (range === 'custom') return this.onCalendar();
    if (range === this.data.range) return;
    return this.applyPeriod(range);
  },
  onCalendar() {
    const end = this.data.today || today();
    const { from, to, range } = this.data;
    this.setData({ panel: 'calendar', draft: { from: from || end, to: to || end, id: range }, presets: model.periods(end) });
  },
  onPreset(e) {
    const choice = this.data.presets[e.currentTarget.dataset.index];
    this.setData({ draft: { ...choice } });
  },
  onDateChange(e) {
    const draft = { ...this.data.draft, id: 'custom' };
    draft[e.currentTarget.dataset.field] = e.detail.value;
    this.setData({ draft });
  },
  onApplyDates() {
    const { from, to, id } = this.data.draft;
    if (to < from) return this.$toast('开始日期不能晚于结束日期');
    if (Date.parse(to) - Date.parse(from) >= 366 * 86400000) return this.$toast('统计范围最多 366 天');
    return this.applyPeriod(['day','week','month'].includes(id) ? id : 'custom', { from, to });
  },
  applyPeriod(range, dates = {}) {
    this.salesRequest = null;
    this.report = null;
    this.setData({ panel: '', range, from: '', to: '', rangeText: '', ...dates });
    this.top();
    return this.load();
  },
  onClose() { if (!this.data.exporting) this.setData({ panel: '' }); },
  onCompare() { this.setData({ compareOpen: !this.data.compareOpen }); },
  onDisclosure() { this.setData({ showDefinition: !this.data.showDefinition }); },
  top() { wx.pageScrollTo({ scrollTop: 0, duration: 0 }); },
  stop() {},

  async onDimension(e) {
    const dimension = e.currentTarget.dataset.value;
    if (this.data.loading || this.data.switching === dimension) return;
    const task = this.rankRequest = {};
    this.setData({ rankError: '', switching: dimension });
    if (dimension === this.data.dimension) return this.setData({ switching: '' });
    try {
      const { list } = await api.stats.breakdown({ ...this.period(), dimension });
      if (this.rankRequest !== task || !this.__authOk) return;
      this.ranking = list;
      this.setData({ ranks: model.rank(list, 5, dimension), rankTotal: list.length, dimension, expanded: false, switching: '' });
    } catch (error) {
      if (this.rankRequest === task && this.__authOk) this.setData({ rankError: error.message, switching: '' });
    }
  },
  onToggleRanks() {
    const expanded = !this.data.expanded;
    this.setData({ expanded, ranks: model.rank(this.ranking, expanded ? this.ranking.length : 5, this.data.dimension) });
  },
  onSeller(e) {
    if (!this.data.canSalesUnits || this.data.dimension !== 'staff') return;
    this.$go(ROUTES.SALES_LIST, { ...this.period(), mode: 'events', sellerId: e.currentTarget.dataset.id });
  }
});

const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { storeTime } = require('../../../utils/format');

// 各业务板块独立请求。即使库存或工单读取失败，已核对的销售报表仍可用。
module.exports = {
  async loadSection(refresh = false) {
    const { section, canRepairStats, canAgent } = this.data;
    if (section === 'stock') return this.loadInventory(refresh);
    if (!(section === 'repair' && canRepairStats || section === 'agent' && canAgent)) return;
    const key = section === 'repair' ? 'repair' : 'agentReport';
    if (!refresh && this.data[key]) return;
    const request = this.segmentRequest = {};
    this.setData({ sectionLoading: true, sectionError: '' });
    try {
      const result = await (section === 'repair' ? api.repair.stats(this.period()) : api.stats.agentEarnings(this.period()));
      if (this.segmentRequest !== request || !this.__authOk) return;
      this.setData({ [key]: result, sectionLoading: false,
        ...(key === 'agentReport' ? { agentRows: result.list.slice(0, 8) } : {}) });
    } catch (e) {
      if (this.segmentRequest === request && this.__authOk) this.setData({ sectionLoading: false, sectionError: e.message });
    }
  },
  onReloadSection() { return this.loadSection(true); },
  onMoreAgents() {
    const { agentRows, agentReport } = this.data;
    this.setData({ agentRows: agentReport.list.slice(0, agentRows.length + 20) });
  },
  onAgentTap(e) {
    const agentId = e.currentTarget.dataset.id;
    this.$go(ROUTES.AGENT_SETTLEMENT, { agentId, status: 'pending' });
  },
  onRepairs() { if (this.data.canRepair) this.$go(ROUTES.REPAIR_BOARD); },

  async loadInventory(refresh, append = false) {
    const { canDashboard, canInventory, inventoryNow, ageing, ageingDays, ageingPage, stockLoading } = this.data;
    if (!canInventory || (stockLoading && !refresh)) return;
    const request = this.stockRequest = {};
    this.setData({ stockLoading: true, stockError: '' });
    try {
      const [dashboard, cards] = await Promise.all([
        !canDashboard || append ? null : api.dashboard.overview({ refresh }),
        api.inventory.cards({ status: 'in_stock', ageingOver: ageingDays, sort: 'oldest', page: append ? ageingPage + 1 : 1, pageSize: 10 })
      ]);
      if (this.stockRequest !== request || !this.__authOk) return;
      const list = append ? ageing.concat(cards.list) : cards.list;
      const current = dashboard?.inventory || (append && inventoryNow) || {
        inStock: cards.summary.inStock, stockCost: cards.summary.costTotal
      };
      this.setData({
        inventoryNow: current, stockLoading: false, stockTime: storeTime(Date.now(), 'HH:mm'),
        ageing: list, ageingPage: cards.page, ageingTotal: cards.total,
        ageingMore: list.length < cards.total && cards.list.length > 0
      });
    } catch (e) {
      if (this.stockRequest === request && this.__authOk) this.setData({ stockLoading: false, stockError: e.message });
    }
  },
  onRefreshInventory() { return this.loadInventory(true); },
  onMoreAgeing() { if (this.data.ageingMore) return this.loadInventory(false, true); },
  onAgeChoice(e) {
    const ageingDays = Number(e.currentTarget.dataset.days);
    if (this.data.ageingDays === ageingDays) return;
    this.setData({ ageingDays, ageing: [], ageingTotal: 0, ageingPage: 0, ageingMore: false });
    return this.loadInventory(true);
  },
  onStockList(e) {
    const { status, age } = e.currentTarget.dataset;
    this.$go(ROUTES.INVENTORY, { status, ...(age ? { ageingOver: this.data.ageingDays } : {}) });
  },

  salesDates() {
    const { salesOpen, salesDay } = this.data;
    return salesOpen ? { from: salesDay, to: salesDay } : this.period();
  },
  onCashActivity() { this.$go(ROUTES.SALES_LIST, { ...this.period(), mode: 'events' }); },
  onCashDay() {
    const day = this.data.salesDay;
    this.$go(ROUTES.SALES_LIST, { from: day, to: day, mode: 'events' });
  },
  onSalesList() { this.$go(ROUTES.SALES_LIST, this.salesDates()); },
  onSoldUnits() { this.$go(ROUTES.SALES_UNITS, this.salesDates()); },
  onToggleSalesDay() {
    if (this.data.salesOpen) {
      this.salesRequest = null;
      this.setData({ salesOpen: false, salesLoading: false });
      return;
    }
    return this.openSalesDay(this.data.to, true);
  },
  onChangeSalesDay(e) { return this.openSalesDay(e.detail.value); },
  openSalesDay(day, scroll) {
    if (!this.data.canSalesUnits) return;
    this.setData({ salesOpen: true, salesDay: day }, () => {
      if (scroll) wx.pageScrollTo({ selector: '#sales-day-detail', offsetTop: -(wx.getWindowInfo().windowWidth * .24), duration: 220 });
    });
    return this.loadSalesDay();
  },
  onReloadSalesDay() { return this.loadSalesDay(); },
  onMoreSalesUnits() {
    const { salesLoading, salesUnits, salesTotal } = this.data;
    if (!salesLoading && salesUnits.length < salesTotal) return this.loadSalesDay(false);
  },
  async loadSalesDay(reset = true) {
    const request = this.salesRequest = {};
    const { salesDay, salesPage, salesUnits } = this.data;
    this.setData({ salesLoading: true, salesError: '',
      ...(reset ? { salesUnits: [], salesTotal: 0, salesSummary: null } : {}) });
    try {
      const result = await api.sales.register({ mode: 'day', from: salesDay, to: salesDay, page: reset ? 1 : salesPage + 1 });
      if (this.salesRequest !== request || !this.__authOk) return;
      this.setData({
        salesUnits: reset ? result.list : salesUnits.concat(result.list), salesTotal: result.total,
        salesPage: result.page, salesSummary: result.summary, salesLoading: false
      });
    } catch (e) {
      if (this.salesRequest === request && this.__authOk) this.setData({ salesError: e.message, salesLoading: false });
    }
  },
  onSale(e) { this.$go(ROUTES.SALES_DETAIL, { id: e.currentTarget.dataset.id }); },
  onUnit(e) { if (this.data.canInventory) this.$go(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id }); }
};

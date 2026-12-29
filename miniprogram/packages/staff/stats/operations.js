const api = require('../../../api/index');
const { ROUTES } = require('../../../utils/router');
const { storeTime } = require('../../../utils/format');

// 仅下发 stock.wxml 和逐台成交模板实际使用的字段。保留脱敏串码、零金额和跳转权限。
const stockFields = ['id', 'name', 'storage', 'ram', 'color', 'ageDays', 'identifierMode', 'imeiMasked', 'serialMasked'];
const saleFields = ['id', 'orderId', 'unitId', 'canOpenUnit', 'name', 'spec', 'soldAt', 'seller', 'payMethod',
  'price', 'refunded', 'net', 'returned', 'archived', 'identifierMode', 'imeiMasked', 'serialMasked'];

function rowPatch(key, offset, items, fields) {
  const rows = fields ? items.map(item => {
    const row = {};
    for (const field of fields) if (item[field] != null) row[field] = item[field];
    return row;
  }) : items;
  if (!offset) return { [key]: rows };
  const patch = {};
  rows.forEach((item, i) => { patch[key + '[' + (offset + i) + ']'] = item; });
  return patch;
}

// 各业务板块独立请求。即使库存或工单读取失败，已核对的销售报表仍可用。
module.exports = {
  async loadSection(refresh = false) {
    if (!this.canReadReport()) return;
    const { section, canRepairStats, canAgent } = this.data;
    if (section === 'sales' && this.data.salesOpen && this.salesDirty) return this.loadSalesDay();
    if (!(section === 'repair' && canRepairStats || section === 'agent' && canAgent)) return;
    const key = section === 'repair' ? 'repair' : 'agentReport';
    if (!refresh && this.data[key]) return;
    const request = this.segmentRequest = {};
    this.setData({ sectionLoading: true, sectionError: '' });
    try {
      const result = await (section === 'repair' ? api.repair.stats(this.period()) : api.stats.agentEarnings(this.period()));
      if (this.segmentRequest !== request || !this.canReadReport()) return;
      if (key === 'agentReport') {
        const { list, ...agentReport } = result;
        this.agentList = list;
        this.setData({ agentReport, agentRows: list.slice(0, 8), sectionLoading: false });
      } else this.setData({ repair: result, sectionLoading: false });
    } catch (e) {
      if (this.segmentRequest === request && this.canReadReport()) this.setData({ sectionLoading: false, sectionError: e.message });
    }
  },
  onReloadSection() { return this.loadSection(true); },
  onMoreAgents() {
    if (!this.canReadReport() || this.data.section !== 'agent' || !this.agentList) return;
    const offset = this.data.agentRows.length;
    if (offset < this.agentList.length) this.setData(rowPatch('agentRows', offset, this.agentList.slice(offset, offset + 20)));
  },
  onAgentTap(e) {
    const agentId = e.currentTarget.dataset.id;
    this.$go(ROUTES.AGENT_SETTLEMENT, { agentId, status: 'pending' });
  },
  onRepairs() { if (this.data.canRepair) this.$go(ROUTES.REPAIR_BOARD); },

  async loadInventory(refresh, append = false) {
    const { section, canDashboard, canInventory, ageing, ageingDays, ageingPage, stockLoading } = this.data;
    if (!this.canReadReport() || section !== 'stock' || !canInventory) return;
    if (stockLoading && !refresh && this.stockRequest?.days === ageingDays) return;
    const request = this.stockRequest = { days: ageingDays };
    this.retryAgeingPage = false;
    this.setData({ stockLoading: true, stockError: '' });
    try {
      const [dashboard, cards] = await Promise.all([
        !canDashboard || append ? null : api.dashboard.overview({ refresh }),
        api.inventory.cards({ status: 'in_stock', ageingOver: ageingDays, sort: 'oldest', page: append ? ageingPage + 1 : 1, pageSize: 10 })
      ]);
      if (this.stockRequest !== request || !this.canReadReport()) return;
      const offset = append ? ageing.length : 0;
      const patch = rowPatch('ageing', offset, cards.list, stockFields);
      if (!append) {
        patch.stockTime = storeTime(dashboard?.asOf || Date.now(), 'HH:mm');
        patch.inventoryNow = dashboard?.inventory || {
          inStock: cards.summary.inStock, ...(cards.summary.costTotal != null ? { stockCost: cards.summary.costTotal } : {})
        };
      }
      this.setData({
        ...patch, stockLoading: false,
        ageingPage: cards.page, ageingTotal: cards.total,
        ageingMore: offset + cards.list.length < cards.total && cards.list.length > 0
      });
    } catch (e) {
      if (this.stockRequest === request && this.canReadReport()) {
        this.retryAgeingPage = append;
        this.setData({ stockLoading: false, stockError: e.message });
      }
    }
  },
  onRefreshInventory() { return this.loadInventory(true); },
  onRetryInventory() {
    if (!this.data.stockLoading) return this.retryAgeingPage ? this.loadInventory(false, true) : this.loadInventory(true);
  },
  onMoreAgeing() { if (this.data.ageingMore) return this.loadInventory(false, true); },
  onAgeChoice(e) {
    const ageingDays = Number(e.currentTarget.dataset.days);
    if (!this.canReadReport() || this.data.section !== 'stock' || this.data.ageingDays === ageingDays) return;
    this.setData({ ageingDays, ageing: [], ageingTotal: 0, ageingPage: 0, ageingMore: false });
    // 切换库龄只改变设备过滤条件。工作台仍按原有账号、日期和业务变更规则复用。
    return this.loadInventory(false);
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
      this.salesDirty = false;
      this.setData({ salesOpen: false, salesLoading: false });
      return;
    }
    return this.openSalesDay(this.data.to, true);
  },
  onChangeSalesDay(e) { return this.openSalesDay(e.detail.value); },
  openSalesDay(day, scroll) {
    if (!this.canReadReport() || this.data.section !== 'sales' || !this.data.canSalesUnits) return;
    this.setData({ salesOpen: true, salesDay: day }, () => {
      if (scroll) wx.pageScrollTo({ selector: '#sales-day-detail', offsetTop: -(wx.getWindowInfo().windowWidth * .24), duration: 220 });
    });
    return this.loadSalesDay();
  },
  onReloadSalesDay() { if (!this.data.salesLoading) return this.loadSalesDay(!this.retrySalesPage); },
  onMoreSalesUnits() {
    const { salesLoading, salesUnits, salesTotal } = this.data;
    if (!salesLoading && salesUnits.length < salesTotal) return this.loadSalesDay(false);
  },
  async loadSalesDay(reset = true) {
    if (!this.canReadReport() || this.data.section !== 'sales' || !this.data.canSalesUnits || !this.data.salesOpen) return;
    const request = this.salesRequest = {};
    const { salesDay, salesPage, salesUnits } = this.data;
    this.salesDirty = this.retrySalesPage = false;
    this.setData({ salesLoading: true, salesError: '',
      ...(reset ? { salesUnits: [], salesTotal: 0, salesSummary: null } : {}) });
    try {
      const result = await api.sales.register({ mode: 'day', from: salesDay, to: salesDay, page: reset ? 1 : salesPage + 1 });
      if (this.salesRequest !== request || !this.canReadReport()) return;
      this.setData({
        ...rowPatch('salesUnits', reset ? 0 : salesUnits.length, result.list, saleFields), salesTotal: result.total,
        salesPage: result.page, salesSummary: result.summary, salesLoading: false
      });
    } catch (e) {
      if (this.salesRequest === request && this.canReadReport()) {
        this.retrySalesPage = !reset;
        this.setData({ salesError: e.message, salesLoading: false });
      }
    }
  },
  onSale(e) { this.$go(ROUTES.SALES_DETAIL, { id: e.currentTarget.dataset.id }); },
  onUnit(e) { if (this.data.canInventory) this.$go(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id }); }
};

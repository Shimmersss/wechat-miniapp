const { createPage } = require("../../../utils/page"),
  api = require("../../../api/index");
const { confirmSensitive } = require("../../../utils/confirm");
const { writeReport, shareReport } = require("../../../utils/report-file");
const { PERM } = require("../../../constants/roles"),
  { can } = require("../../../utils/permission"),
  { ROUTES } = require("../../../utils/router");
const shanghaiToday = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

createPage({
  requireStaff: true,
  permission: [PERM.STATS_VIEW, PERM.DASHBOARD_VIEW],
  data: {
    ranges: [
      { value: "day", label: "今日" },
      { value: "week", label: "本周" },
      { value: "month", label: "本月" },
    ],
    exporting: false,
    exportPending: null,
    exportReport: null,
    exportFileReady: false,
    canExport: false,
    range: "day",
    from: shanghaiToday(), to: shanghaiToday(),
    dimension: "model",
    dimensions: [
      { value: "model", label: "型号" },
      { value: "staff", label: "员工" },
      { value: "store", label: "门店" },
    ],
    overview: null,
    salesOpen: false,
    salesDay: "",
    salesLastDay: "",
    salesUnits: [],
    salesPage: 0,
    salesTotal: 0,
    salesSummary: null,
    salesLoading: false,
    salesError: "",
    visits: null,
    trend: [],
    breakdown: [],
    ageing: [],
    ageingTotal: 0,
    ageingPage: 0,
    ageingMore: false,
    loading: false,
    error: "",
    canInventory: false,
    canRepairStats: false,
    repair: null,
    canAgent: false,
    agentReport: null,
    // 库存现状（从工作台迁移）：在库/成本/今日入库 + 在途/待复检/维修/出借
    inventoryNow: null,
    trendMetric: "amount",
    trendMetrics: [
      { value: "amount", label: "销售净额" },
      { value: "profit", label: "净毛利" },
      { value: "uv", label: "访客UV" },
    ],
  },
  onLoad() {
    this.setData({
      canRepairStats: can(this.data.user, [
        PERM.STATS_VIEW,
        PERM.REPAIR_HANDLE,
        PERM.REPAIR_QUOTE,
        PERM.REPAIR_CASH,
      ]),
      canSalesUnits: can(this.data.user, [PERM.STATS_VIEW, PERM.SALES_CREATE, PERM.REFUND]),
      canInventory: can(this.data.user, PERM.INVENTORY_VIEW),
      canExport: can(this.data.user, PERM.EXPORT),
      canAgent: can(this.data.user, [PERM.AGENT_SETTLE, PERM.AGENT_REVIEW]),
    });
    return this.load();
  },
  onShow() {
    if (this.data.salesOpen) return this.loadSalesDay();
  },
  onUnload() {
    this.salesRequest = null;
  },
  onPullDownRefresh() {
    return Promise.all([
      this.load({ refresh: true }),
      this.data.salesOpen ? this.loadSalesDay() : null,
    ]).finally(() => wx.stopPullDownRefresh());
  },
  async load({ refresh = false, rangeChanged = false } = {}) {
    const revision = (this.revision = (this.revision || 0) + 1),
      params = this.period();
    this.setData({ loading: true, error: "", ...(rangeChanged ? { overview: null, trend: [], chartRows: [], breakdown: [], repair: null, agentReport: null, visits: null } : {}) });
    try {
      const [
        { overview, visits, trend, "visit-trend": visitTrend, breakdown },
        repair,
        agentReport,
        inventoryNow,
      ] = await Promise.all([
        api.stats.bundle({ ...params, dimension: this.data.dimension }),
        this.data.canRepairStats
          ? api.repair.stats(params)
          : Promise.resolve(null),
        this.data.canAgent
          ? api.stats.agentEarnings(params)
          : Promise.resolve(null),
        // 库存现状来自工作台接口（报表接口没有库存维度）。
        // 没有库存查看权限时不请求，避免多余调用与字段泄露。
        this.data.canInventory && (!rangeChanged || !this.data.inventoryNow)
          ? api.dashboard.overview({ refresh }).then((d) => d.inventory).catch(() => null)
          : Promise.resolve(this.data.inventoryNow),
      ]);
      if (revision !== this.revision) return;
      const rows = trend.list.map((row) => ({
        ...row,
        uv: (visitTrend.list.find((v) => v.day === row.day) || {}).uv || 0,
      }));
      this.setData({
        overview,
        visits,
        repair,
        agentReport,
        inventoryNow,
        trend: rows,
        from: rows[0]?.day || params.from || shanghaiToday(),
        to: rows[rows.length - 1]?.day || params.to || shanghaiToday(),
        breakdown: breakdown.list,
        trendMetric:
          this.data.trendMetric === "profit" && overview.profit === undefined
            ? "amount"
            : this.data.trendMetric,
      });
      this.chart();
      if (this.data.canInventory && (!rangeChanged || !this.data.ageingPage)) {
        await this.loadAgeing(true);
      }
    } catch (e) {
      if (revision === this.revision) this.setData({ error: e.message });
    } finally {
      if (revision === this.revision) this.setData({ loading: false });
    }
  },
  async loadAgeing(reset) {
    try {
      const page = reset ? 1 : this.data.ageingPage + 1,
        res = await api.stats.ageing({ days: 31, page, pageSize: 20 }),
        ageing = reset ? res.list : this.data.ageing.concat(res.list);
      this.setData({
        ageing,
        ageingPage: page,
        ageingTotal: res.total,
        ageingMore: ageing.length < res.total,
      });
    } catch (e) {
      this.setData({ error: e.message });
    }
  },
  onMoreAgeing() {
    return this.loadAgeing(false);
  },
  period() {
    const { range, from, to } = this.data;
    return range === "custom" ? { from, to } : { range };
  },
  onDateChange(e) {
    const dates = { from: this.data.from, to: this.data.to };
    const key = e.currentTarget.dataset.field;
    dates[key] = e.detail.value;
    if (dates.from > dates.to) dates[key === "from" ? "to" : "from"] = e.detail.value;
    if (Date.parse(dates.to) - Date.parse(dates.from) >= 366 * 86400000)
      return this.$toast("统计范围最多 366 天");
    this.setData({ ...dates, range: "custom", salesOpen: false });
    return this.load({ rangeChanged: true });
  },
  onRangeTap(e) {
    const range = e.currentTarget.dataset.value;
    if (range === this.data.range) return;
    this.setData({ range, salesOpen: false });
    return this.load({ rangeChanged: true });
  },
  async onDimension(e) {
    const dimension = e.currentTarget.dataset.value;
    if (this.data.loading) return;
    if (this.pendingBreakdown?.dimension === dimension) return;
    if (dimension === this.data.dimension && !this.pendingBreakdown) return;
    const revision = this.revision;
    const request = { dimension };
    this.pendingBreakdown = request;
    if (dimension === this.data.dimension) {
      this.pendingBreakdown = null;
      return;
    }
    this.setData({ error: '' });
    try {
      const result = await api.stats.breakdown({ ...this.period(), dimension });
      if (this.revision === revision && this.pendingBreakdown === request) {
        this.setData({ dimension, breakdown: result.list });
      }
    } catch (error) {
      if (this.revision === revision && this.pendingBreakdown === request) {
        this.setData({ error: error.message });
      }
    } finally {
      if (this.pendingBreakdown === request) this.pendingBreakdown = null;
    }
  },
  onMetric(e) {
    if (
      e.currentTarget.dataset.value === "profit" &&
      this.data.overview.profit === undefined
    )
      return;
    this.setData({ trendMetric: e.currentTarget.dataset.value });
    this.chart();
  },
  chart() {
    const rows = this.data.trend,
      metric = this.data.trendMetric;
    const max = Math.max(
      1,
      ...rows.map((r) => Math.abs(Number(r[metric]) || 0)),
    );
    this.setData({
      chartRows: rows.map((row) => ({
        ...row,
        chartValue: row[metric],
        width: Math.max(
          1,
          Math.round((Math.abs(Number(row[metric]) || 0) / max) * 100),
        ),
        negative: Number(row[metric]) < 0,
      })),
    });
  },

  async onExport() {
    if (this.data.exporting || this.data.exportPending || !this.data.canExport)
      return;
    this.setData({ exporting: true, error: "" });
    try {
      const confirmation = await confirmSensitive({
        title: "导出销售退款明细",
        content: "填写导出原因，文件含授权可见的经营数据",
        needReason: true,
      });
      if (!confirmation.confirmed) return;
      this.setData({
        exportPending: {
          requestKey:
            "report_" + Date.now() + "_" + Math.random().toString(36).slice(2),
          ...this.period(),
          reason: confirmation.reason,
        },
      });
      await this.sendExport();
    } catch (e) {
      this.setData({ error: e.message });
    } finally {
      this.setData({ exporting: false });
    }
  },
  async sendExport() {
    const input = this.data.exportPending;
    if (!input) return;
    try {
      const report = await api.stats.exportReport(
        JSON.parse(JSON.stringify(input)),
      );
      this.setData({
        exportReport: { ...report, range: input.range || "custom", from: input.from || "", to: input.to || "" },
        exportPending: null,
      });
    } catch (e) {
      if (Number(e.code) >= 400 && Number(e.code) < 500)
        this.setData({ exportPending: null });
      throw e;
    }
  },
  async onRetryExport() {
    if (this.data.exporting || !this.data.exportPending) return;
    this.setData({ exporting: true, error: "" });
    try {
      await this.sendExport();
    } catch (e) {
      this.setData({ error: e.message });
    } finally {
      this.setData({ exporting: false });
    }
  },
  async onDownloadExport() {
    if (this.data.exporting || !this.data.exportReport) return;
    this.setData({ exporting: true, error: "", exportFileReady: false });
    try {
      const report = await api.stats.exportContent(this.data.exportReport.id),
        filePath = await writeReport(report);
      this.setData({ exportFileReady: true });
      await shareReport(filePath, report.filename);
    } catch (e) {
      if (!String(e.errMsg || "").includes("cancel"))
        this.setData({
          error:
            (this.data.exportFileReady
              ? "CSV已保存，分享未完成："
              : "保存文件失败：") + (e.message || e.errMsg || "请重试"),
        });
    } finally {
      this.setData({ exporting: false });
    }
  },
  /** 代理对账：点代理进入收益转账，只看该代理的待转账记录 */
  onAgentTap(e) {
    const { id, name } = e.currentTarget.dataset;
    this.$go(ROUTES.AGENT_SETTLEMENT, {
      agentId: id,
      agentName: name,
      status: "pending",
    });
  },
  onSalesList() {
    this.$go(ROUTES.SALES_LIST, this.salesDates());
  },
  salesDates() {
    const { from, to, salesOpen, salesDay } = this.data;
    return salesOpen ? { from: salesDay, to: salesDay } : { from, to };
  },
  onSoldUnits() {
    this.$go(ROUTES.SALES_UNITS, this.salesDates());
  },
  onToggleSalesDay() {
    if (this.data.salesOpen) {
      this.setData({ salesOpen: false });
      return;
    }
    return this.openSalesDay(this.data.to);
  },
  onTrendDay(e) {
    return this.openSalesDay(e.currentTarget.dataset.day, true);
  },
  onChangeSalesDay(e) {
    return this.openSalesDay(e.detail.value);
  },
  openSalesDay(day, scroll = false) {
    if (!this.data.canSalesUnits) return;
    this.setData({ salesOpen: true, salesDay: day, salesLastDay: shanghaiToday() }, () => {
      if (scroll) wx.pageScrollTo({ selector: "#sales-day-detail", offsetTop: -16, duration: 240 });
    });
    return this.loadSalesDay();
  },
  onReloadSalesDay() {
    return this.loadSalesDay();
  },
  onMoreSalesUnits() {
    if (!this.data.salesLoading && this.data.salesUnits.length < this.data.salesTotal) {
      return this.loadSalesDay(false);
    }
  },
  async loadSalesDay(reset = true) {
    const request = this.salesRequest = {};
    const { salesDay, salesPage } = this.data;
    this.setData({
      salesLoading: true,
      salesError: "",
      ...(reset ? { salesUnits: [], salesTotal: 0, salesSummary: null } : {}),
    });
    try {
      const result = await api.sales.units({ mode: "day", day: salesDay, page: reset ? 1 : salesPage + 1 });
      if (this.salesRequest !== request) return;
      this.setData({
        salesUnits: reset ? result.list : this.data.salesUnits.concat(result.list),
        salesTotal: result.total,
        salesPage: result.page,
        salesSummary: result.summary,
      });
    } catch (error) {
      if (this.salesRequest === request) this.setData({ salesError: error.message });
    } finally {
      if (this.salesRequest === request) this.setData({ salesLoading: false });
    }
  },
  onSale(e) {
    this.$go(ROUTES.SALES_DETAIL, { id: e.currentTarget.dataset.id });
  },
  onUnit(e) {
    this.$go(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id });
  },
});

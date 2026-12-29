const api = require('../../../api/index');
const { confirmSensitive } = require('../../../utils/confirm');
const { verifySession } = require('../../../utils/auth');
const { writeReport, shareReport, discardReport } = require('../../../utils/report-file');
const { storeTime } = require('../../../utils/format');
const { dateLine } = require('./insights');

const card = record => ({
  id: record.id, rows: record.rows, period: dateLine(record, true),
  expires: storeTime(record.expiresAt,'HH:mm:ss')
});

module.exports = {
  onOpenExports() {
    if (!this.data.canExport || !this.data.overview || this.data.loading) return;
    this.setData({ panel: 'export', exportError: '', exportInfo: '' });
    return this.loadExports();
  },
  async loadExports(append = false) {
    if (!this.__authOk || !this.data.canExport || this.data.exporting) return;
    const request = this.exportRequest = {};
    this.setData({ exportLoading: true, historyError: '' });
    try {
      const result = await api.stats.exports({ page: append === true ? this.data.exportPage + 1 : 1, pageSize: 8 });
      if (this.exportRequest !== request || !this.__authOk) return;
      const rows = result.list.map(card);
      const entries = append === true ? this.data.exports.concat(rows.filter(x => !this.data.exports.some(y => x.id === y.id))) : rows;
      this.setData({ exports: entries, exportPage: result.page, exportMore: result.page * result.pageSize < result.total });
    } catch (e) {
      if (this.exportRequest === request && this.__authOk) this.setData({ historyError: e.message || '记录读取失败' });
    } finally {
      if (this.exportRequest === request && this.__authOk) this.setData({ exportLoading: false });
    }
  },
  onMoreExports() { return this.loadExports(true); },
  async onExport() {
    if (!this.data.canExport || !this.data.overview || this.data.exporting || this.data.exportPending || this.data.loading) return;
    const input = this.period();
    this.setData({ exporting: true, exportError: '', exportInfo: '' });
    try {
      const confirmation = await confirmSensitive({
        title: '导出销售退款明细', needReason: true, confirmText: '导出',
        content: dateLine(input,true) + '，按收款和退款发生日逐台导出。文件含授权经营数据，金额遮挡不影响文件内容。'
      });
      if (!confirmation.confirmed || !this.__authOk) return;
      this.setData({ exportPending: {
        requestKey: 'report_' + Date.now() + '_' + Math.random().toString(36).slice(2), ...input, reason: confirmation.reason
      }, pendingPeriod: dateLine(input,true) });
      await this.sendExport();
    } finally { if (this.__authOk) this.setData({ exporting: false }); }
  },
  async onRetryExport() {
    if (!this.__authOk || this.data.exporting || !this.data.exportPending) return;
    this.setData({ exporting: true, exportError: '' });
    try { await this.sendExport(); }
    finally { if (this.__authOk) this.setData({ exporting: false }); }
  },
  async sendExport() {
    const input = this.data.exportPending;
    if (!input) return;
    try {
      const report = await api.stats.exportReport({ ...input });
      if (!this.__authOk) return;
      this.exportRequest = null;
      this.setData({
        exportPending: null, exportInfo: '已生成 ' + report.rows + ' 行明细。', exportLoading: false,
        exports: [card({ ...input, ...report }), ...this.data.exports.filter(r => r.id !== report.id)]
      });
    } catch (e) {
      if (!this.__authOk) return;
      const rejected = e.code >= 400 && e.code < 500 && ![408,429].includes(e.code);
      this.setData({ exportError: e.message || '未收到回执', ...(rejected ? { exportPending: null } : {}) });
    }
  },
  async onDownloadExport(e) {
    const { id } = e.currentTarget.dataset;
    if (!this.__visible || !this.__authOk || this.data.exporting || !this.data.canExport || !this.data.exports.some(r => r.id === id)) return;
    this.setData({ exporting: true, downloading: id, exportError: '', exportInfo: '' });
    let filePath, stale = false;
    try {
      const report = await api.stats.exportContent(id);
      if (!this.__authOk || report.id !== id) return;
      filePath = await writeReport(report);
      // 下载期间若切换账号、权限被收回或已经离开页面，不再调起文件分享。
      const current = await verifySession(true);
      if (!this.__authOk || !this.__visible || !current || current.id !== this.data.user?.id) return;
      await shareReport(filePath,report.filename);
    } catch (e) {
      if (!this.__authOk) return;
      stale = Number(e.code) === 410;
      if (!String(e.errMsg || '').includes('cancel')) this.setData({ exportError: e.message || e.errMsg || '分享未完成，可重新下载' });
    } finally {
      if (filePath) discardReport(filePath);
      if (this.__authOk) {
        this.setData({ exporting: false, downloading: '' });
        if (stale) await this.loadExports();
      }
    }
  }
};

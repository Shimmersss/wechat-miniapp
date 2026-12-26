const { createPage } = require('../../../utils/page');
const { confirmSensitive } = require('../../../utils/confirm');
const { PERM } = require('../../../constants/roles');
const api = require('../../../api/index');
const { writeTicket } = require('./ticket-pdf');

createPage({
  requireStaff: true,
  permission: [PERM.SALES_CREATE, PERM.REFUND],
  data: { ticket: null, loading: false, exporting: false, error: '', width: 58, widths: [58, 80] },

  onLoad(query) {
    this.id = query.id;
    return this.load();
  },
  onUnload() { this.destroyed = true; },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  async load() {
    if (this.data.loading || this.data.exporting) return;
    this.setData({ loading: true, error: '', ticket: null });
    try {
      const ticket = await api.sales.ticketPreview(this.id);
      if (!this.destroyed) this.setData({ ticket: {
        ...ticket, items: ticket.items.map((item, index) => ({ ...item, line: index + 1 }))
      } });
    } catch (e) {
      if (!this.destroyed) this.setData({ error: e.message || '小票加载失败' });
    } finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  onWidth(e) {
    if (!this.data.exporting) this.setData({ width: Number(e.currentTarget.dataset.width) });
  },
  async onPrint() {
    const { width, ticket, brand, exporting, privacy } = this.data;
    if (exporting || !ticket || privacy) return;
    this.setData({ exporting: true, error: '' });
    try {
      const confirm = await confirmSensitive({
        title: '导出销售小票', needReason: true, confirmText: '导出',
        content: '将生成 ' + width + ' 毫米顾客联，包含成交与退款金额。此操作会记入审计日志。'
      });
      if (!confirm.confirmed || this.destroyed || this.data.privacy) return;
      const snapshot = await api.sales.ticket(this.id, { width, refundCount: ticket.refundCount, reason: confirm.reason });
      if (this.destroyed || this.data.privacy) return;
      const filePath = await writeTicket(snapshot, width, brand.name);
      if (this.destroyed || this.data.privacy) return;
      await new Promise((resolve, reject) => wx.openDocument({
        filePath, fileType: 'pdf', showMenu: true, success: resolve, fail: reject
      }));
    } catch (e) {
      if (this.destroyed) return;
      this.setData({ error: e.message || '小票文件未能打开，请重试', ...(e.code === 409 ? { ticket: null } : {}) });
      wx.pageScrollTo({ scrollTop: 0, duration: 100 });
    } finally { if (!this.destroyed) this.setData({ exporting: false }); }
  }
});

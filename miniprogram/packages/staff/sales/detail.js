const { createPage } = require('../../../utils/page');
const api = require('../../../api/index');
const { PERM } = require('../../../constants/roles');
const { can } = require('../../../utils/permission');
const { SALES_STATUS, SETTLEMENT_STATUS } = require('../../../constants/status');
const { confirmSensitive } = require('../../../utils/confirm');
const { ROUTES } = require('../../../utils/router');
const events = require('../../../utils/events');
const media = require('../../../utils/media');
const submissions = require('../../../utils/sales-pending');

createPage({
  requireStaff: true, permission: [PERM.SALES_CREATE, PERM.REFUND, PERM.STATS_VIEW],
  data: {
    id: '', detail: null, error: '', note: '', loading: false, saving: false, canRefund: false,
    editor: null, pending: null, canReceipt: false, canInventory: false, uploading: false
  },
  onLoad(q) {
    this.actor = this.data.user;
    this.setData({
      id: q.id, statusMap: SALES_STATUS, settlementMap: SETTLEMENT_STATUS,
      canRefund: can(this.actor, PERM.REFUND),
      canReceipt: can(this.actor, [PERM.SALES_CREATE, PERM.REFUND]),
      canInventory: can(this.actor, PERM.INVENTORY_VIEW)
    });
    return this.load();
  },
  onShow() {
    if (this.data.saving) return;
    try {
      const pending = submissions.read(this.actor, 'refund');
      if (this.data.pending?.requestKey !== pending?.requestKey) {
        this.setData({ pending, editor: null });
        if (!pending) this.load();
      }
    } catch (e) { this.setData({ error: e.message }); }
  },
  onUnload() { this.destroyed = true; },
  onPullDownRefresh() { this.load().finally(() => wx.stopPullDownRefresh()); },
  async load() {
    if (this.data.saving || this.data.loading || this.data.uploading || this.data.editor) return;
    this.setData({ loading: true, error: '' });
    try {
      const detail = await api.sales.detail(this.data.id);
      if (!this.destroyed) this.setData({ detail });
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message, detail: null }); }
    finally { if (!this.destroyed) this.setData({ loading: false }); }
  },
  onTicket() {
    if (this.data.canReceipt && this.data.detail && !this.data.pending) this.$go(ROUTES.SALES_TICKET, { id: this.data.id });
  },
  onCopy() {
    if (this.data.detail) wx.setClipboardData({ data: this.data.detail.no });
  },
  async onPreviewReceipt(e) {
    if (this.data.privacy) return;
    try {
      const url = (await api.file.detail(e.currentTarget.dataset.id)).url;
      if (!this.destroyed && !this.data.privacy) wx.previewImage({ current: url, urls: [url] });
    } catch (err) { this.$toast(err.message); }
  },
  async onAddReceipts() {
    const { canReceipt, uploading, saving, loading, pending, editor, detail } = this.data;
    if (!canReceipt || uploading || saving || loading || pending || editor || !detail) return;
    const room = Math.min(9, 20 - (detail.receipts || []).length);
    if (room <= 0) return this.$toast('每张销售单最多 20 张收款凭证');
    this.setData({ uploading: true, error: '' });
    try {
      const files = await media.pickAndUpload({ count: room, scope: 'internal', purpose: 'sales_receipt' });
      if (!files.length || this.destroyed) return;
      const confirm = await confirmSensitive({ title: '补传收款凭证', content: '仅内部可见，将记录到操作日志。', needReason: true });
      if (!confirm.confirmed || this.destroyed) return;
      const updated = await api.sales.addReceipts(this.data.id, {
        receipts: files.map(f => ({ fileId: f.fileId })), reason: confirm.reason
      });
      if (!this.destroyed) this.setData({ detail: updated });
    } catch (e) {
      if (!this.destroyed && !/cancel/.test(e.errMsg || '')) this.setData({ error: e.message || '凭证未完成上传' });
    } finally { if (!this.destroyed) this.setData({ uploading: false }); }
  },
  onRefund() {
    const { canRefund, saving, uploading, loading, pending, detail, privacy } = this.data;
    if (!canRefund || saving || uploading || loading || pending || !detail) return;
    if (privacy) return this.$toast('请先显示金额，核实可退余额');
    const items = detail.items.filter(i => i.returnable).map(i => ({ ...i, selected: false, amount: '' }));
    this.setData({ editor: { kind: 'return', items }, error: '', note: '' }, () =>
      wx.pageScrollTo({ selector: '#refund-editor', duration: 180 }));
  },
  onKind(e) {
    if (this.data.saving || !this.data.editor || this.data.editor.kind === e.currentTarget.dataset.value) return;
    this.setData({ 'editor.kind': e.currentTarget.dataset.value,
      'editor.items': this.data.editor.items.map(i => ({ ...i, amount: '' })) });
  },
  changeItem(e, key) {
    if (this.data.saving || !this.data.editor || this.data.privacy) return;
    const i = this.data.editor.items.findIndex(item => item.id === e.currentTarget.dataset.id);
    if (i >= 0) this.setData({ ['editor.items[' + i + '].' + key]: e.detail.value });
  },
  onItem(e) { this.changeItem(e, 'selected'); },
  onAmount(e) { this.changeItem(e, 'amount'); },
  onClose() { if (!this.data.saving) this.setData({ editor: null }); },
  async onSubmitRefund() {
    const { saving, pending, editor, privacy, id } = this.data;
    if (saving || pending || !editor || privacy) return;
    const selected = editor.items.filter(i => i.selected);
    const kind = editor.kind;
    if (!selected.length) return this.$toast('请选择退款设备');
    for (const item of selected) {
      if (kind === 'return' && item.amount === '') continue;
      if (!/^\d{1,12}(\.\d{1,2})?$/.test(String(item.amount)) || Number(item.amount) > item.remaining ||
          (kind === 'adjustment' && !Number(item.amount))) return this.$toast('请核实退款金额与可退余额');
    }
    let row;
    this.setData({ saving: true, error: '', note: '' });
    try {
      const confirmation = await confirmSensitive({
        title: kind === 'return' ? '确认已办理退货退款' : '确认已办理差价退款',
        content: '共 ' + selected.length + ' 台。' + (kind === 'return' ? '退货设备进入复检，不能直接销售。' : '仅登记差价，设备保持已售。') + '请确认已实际退款。',
        needReason: true
      });
      if (!confirmation.confirmed || this.destroyed) return;
      row = submissions.begin(this.actor, 'refund', id);
      const detail = await api.sales.refund(id, {
        requestKey: row.requestKey, kind, reason: confirmation.reason,
        items: selected.map(i => ({ itemId: i.id, ...(i.amount !== '' ? { amount: i.amount } : {}) }))
      });
      if (detail?.id !== id) throw new Error('未收到本单退款回执');
      submissions.finish(this.actor, row);
      if (!this.destroyed) this.setData({ detail, editor: null, note: '退款已入账' });
      events.emit('inventory:changed', { saleId: id });
    } catch (e) {
      if (row && submissions.rejected(e)) submissions.finish(this.actor, row);
      if (!this.destroyed) {
        try {
          const unsettled = submissions.read(this.actor, 'refund');
          this.setData({ pending: unsettled, error: unsettled ? '' : e.message, editor: unsettled ? null : editor });
        } catch (storageError) {
          this.setData({ error: storageError.message || '无法读取本机核对记录，请先核实退款结果', editor: null });
        }
      }
    } finally {
      if (!this.destroyed) {
        this.setData({ saving: false });
        wx.pageScrollTo({ scrollTop: 0, duration: 150 });
      }
    }
  },
  async onReconcile() {
    const { saving, pending, id } = this.data;
    if (saving || !pending) return;
    if (pending.orderId !== id) return this.$go(ROUTES.SALES_DETAIL, { id: pending.orderId });
    this.setData({ saving: true, error: '' });
    try {
      const result = await submissions.check(this.actor, pending, api.sales.reconcile);
      if (!result || this.destroyed) return;
      const committed = result.state === 'committed';
      this.setData({ pending: null, saving: false, editor: null,
        note: committed ? '原退款已入账，无需再次操作。' : '退款未入账，原提交已结束。请核实实际退款后重新登记。' });
      if (committed) events.emit('inventory:changed', { saleId: id });
      await this.load();
    } catch (e) { if (!this.destroyed) this.setData({ error: e.message }); }
    finally { if (!this.destroyed) this.setData({ saving: false }); }
  },
  onUnit(e) {
    if (this.data.canInventory) this.$go(ROUTES.INVENTORY_DETAIL, { id: e.currentTarget.dataset.id });
  }
});

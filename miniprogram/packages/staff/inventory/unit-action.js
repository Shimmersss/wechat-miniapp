const events = require('../../../utils/events');
const pending = require('../../../utils/unit-pending');

const submission = {
  syncReceipt() {
    if (!this.__authOk) return true;
    let row, error = '';
    try { row = pending.read(this.data.user); }
    catch (err) { error = err.message || '请检查本机存储并核对库存提交'; }
    const receipt = row ? { label: row.label, time: row.time, same: this.data.id === row.id } : null;
    this.setData({ receipt, receiptError: error, receiptBusy: false });
    return !!(error || row);
  },
  blockedByReceipt() {
    if (this.data.receiptBusy) return true;
    if (!this.syncReceipt()) return false;
    if (this.__visible && !this.data.editor) wx.pageScrollTo?.({ scrollTop: 0, duration: 120 });
    this.$toast('请先核对上次库存操作');
    return true;
  },
  submitUnit(operation, id, write) {
    return pending.write(this.data.user, operation, id, write);
  },
  async onCheckReceipt() {
    if (!this.__authOk || !this.__visible || this.data.receiptBusy || this.data.saving || this.data.busy) return;
    this.setData({ receiptBusy: true, receiptError: '' });
    try {
      const row = pending.read(this.data.user);
      if (!row) {
        this.syncReceipt();
        return this.$toast('原提交已核对，请刷新');
      }
      const result = await pending.check(this.data.user, row);
      if (result) events.emit('inventory:changed', { id: row.id });
      if (!this.__authOk) return;
      this.setData({ receipt: null });
      await this.receiptResolved(row, result);
    } catch (error) {
      if (this.__authOk) this.setData({ receiptError: error.message || '结果暂不可查，请稍后再核对' });
    } finally {
      if (this.__authOk) this.setData({ receiptBusy: false });
    }
  }
};

module.exports = { submission };

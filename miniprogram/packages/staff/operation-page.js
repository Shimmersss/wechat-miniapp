// 接修和借还交接均要在写入前留核对号。隐藏页面只暂存回执，回到原页再跳转或刷新。
const theme = require('../../utils/theme');

const base = () => ({
  pending: null, pendingIssue: '', error: '', busy: false, saving: false, scanning: false, uploading: false,
  dark: theme.get() === 'dark'
});
function operationPage(pending) {
  return {
    alive() { return this.__authOk && this.__visible && !this.disposed; },
    idle() {
      const d = this.data;
      return this.alive() && !d.pending && !d.pendingIssue && !d.saving && !d.busy && !d.uploading && !d.scanning;
    },
    resume() {
      this.setData({ dark: theme.get() === 'dark' });
      if (!this.data.saving) this.readPending();
    },
    readPending() {
      try {
        const row = pending.read(this.data.user);
        this.setData({ pending: row, pendingIssue: '' });
        return !!row;
      } catch (error) {
        this.setData({ pendingIssue: error.message });
        return true;
      }
    },
    async onResolve() {
      const { pending: row, saving, user } = this.data;
      if (!row || saving || !this.alive()) return;
      this.setData({ saving: true, pendingIssue: '' });
      try {
        const receipt = await pending.check(user, row);
        if (!this.__authOk || this.disposed) return;
        if (!this.__visible) {
          if (receipt) this.savedReceipt = receipt;
          else this.unwritten = row;
          return;
        }
        this.setData({ pending: null, saving: false, error: '' });
        if (!receipt) {
          this.$toast('原操作未写入，可重新核对后提交');
          if (this.afterAbsent) return this.afterAbsent(row);
          return;
        }
        return this.showReceipt(receipt, true);
      } catch (error) {
        if (this.alive()) this.setData({ pendingIssue: error.message || '未能核实结果，请重试' });
      } finally { if (this.__authOk && !this.disposed) this.setData({ saving: false }); }
    },
    async persist(operation, id, attempt) {
      if (!this.idle() || this.readPending()) return;
      this.setData({ saving: true, error: '' });
      try {
        const result = await pending.write(this.data.user, operation, id, attempt);
        if (!this.__authOk || this.disposed) return;
        if (!this.__visible) { this.savedReceipt = result; return; }
        this.setData({ saving: false });
        return this.showReceipt(result);
      } catch (error) {
        if (!this.__authOk || this.disposed) return;
        if (this.readPending()) {
          this.protect?.();
          if (this.alive()) wx.pageScrollTo({scrollTop:0,duration:0});
          return;
        }
        const msg = error.message || '提交未完成，请重试';
        this.setData({ error: msg });
        this.onWriteError?.(error);
        if (this.alive()) this.$toast(msg);
      } finally { if (this.__authOk && !this.disposed) this.setData({ saving: false }); }
    },
    onKeep() {}
  };
}

module.exports = { base, operationPage };

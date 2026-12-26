const { createPage } = require('../../../utils/page');
const { ROUTES, redirect } = require('../../../utils/router');
const { confirmSensitive } = require('../../../utils/confirm');
const { scan, unitCode, serialValue } = require('../../../utils/scan');
const api = require('../../../api/index');
const { pageOptions } = require('./count-list');
const { statusText } = require('./count-common');

const marks = {
  matched: { label: '已盘到', tone: 'green' }, duplicate: { label: '重复扫码', tone: 'gray' },
  out_of_scope: { label: '范围外', tone: 'orange' }, unknown: { label: '未知编号', tone: 'orange' }
};
function parse(raw) {
  const lines = String(raw || '').split(/\r\n?|\n/).map(v => v.trim()).filter(Boolean);
  if (lines.length < 1 || lines.length > 100) throw Error('每次请输入 1～100 行编号');
  return lines.map((v, i) => {
    const code = unitCode(/^(S\/N|SN[\s:：#]|SERIAL(?:\s*NO\.?)?[\s:：#])/i.test(v) ? serialValue(v) : v);
    if (!/^[a-z0-9-]{1,80}$/i.test(code)) throw Error('第 ' + (i + 1) + ' 行无法识别，请核实标签或串码');
    return code;
  });
}
function signal(result) {
  try {
    if (result === 'matched') wx.vibrateShort?.({ type: 'light' });
    else if (result === 'duplicate') wx.vibrateShort?.({ type: 'medium' });
    else wx.vibrateLong?.();
  } catch (_) {}
}

const methods = {
  ready() { return this.idle() && this.data.open && !this.data.loading && !this.data.error; },
  onResult() {
    const id = this.data.summary?.reportId;
    if (this.idle() && id) redirect(ROUTES.STOCKTAKE_RESULT, { id });
  },
  onManual() {
    if (this.ready()) this.setData({ panel: 'manual', issue: '', message: '' });
  },
  onInput(e) {
    if (this.data.saving || this.data.pending) return;
    const input = e.detail.value;
    this.setData({ input, count: input.split(/\r\n?|\n/).filter(v => v.trim()).length, issue: '' });
  },
  onReceipt() {
    if (this.idle() && this.data.last) this.setData({ panel: 'feedback', issue: '' });
  },
  presentScans(receipt) {
    const feedback = receipt.list.map((x, index) => ({
      index, ...x, ...marks[x.result], statusText: statusText(x.status),
      info: x.previousScanner ? x.previousScanner + ' 已登记，本次不重复计数' : x.message
    }));
    const summary = [
      ['matched','盘到'], ['duplicate','重复'], ['unknown','未知'], ['out_of_scope','范围外']
    ].map(([key, label]) => {
      const n = feedback.filter(x => x.result === key).length;
      return n ? label + ' ' + n : '';
    }).filter(Boolean).join(' · ');
    const count = feedback.length;
    const last = count === 1 ? feedback[0] : {
      label: '本批 ' + count + ' 条', tone: feedback.every(x => x.result === 'matched') ? 'green' : 'orange', info: summary
    };
    this.setData({ feedback, last, input: '', count: 0, message: '', issue: '', panel: count > 1 ? 'feedback' : '' });
    signal(last.result || (last.tone === 'green' ? 'matched' : 'unknown'));
  },
  async sendCodes(codes) {
    const receipt = await this.execute('sessions.scan', request =>
      api.inventory.scanStocktake(this.data.id, { codes, ...request }));
    if (!receipt) return null;
    this.presentScans(receipt);
    return receipt;
  },
  async onSubmitCodes() {
    if (!this.ready() || this.data.panel !== 'manual') return;
    let codes;
    try { codes = parse(this.data.input); }
    catch (error) { this.setData({ issue: error.message }); return; }
    this.setData({ saving: true, issue: '' });
    try {
      const result = await this.sendCodes(codes);
      if (result) await this.afterScan();
    } catch (error) {
      if (this.__authOk) {
        this.setData({ issue: error.message });
        if (Number(error.code) === 409) await this.load();
      }
    } finally { if (this.__authOk) this.setData({ saving: false }); }
  },
  async afterScan() {
    await this.load();
    if (this.__authOk && this.__visible) wx.pageScrollTo({ scrollTop: 0, duration: 120 });
  },
  onScan() { return this.readCamera(false); },
  onScanLoop() { return this.readCamera(true); },
  async readCamera(continuous) {
    if (!this.ready() || this.data.panel) return;
    this.setData({ scanning: true, message: '' });
    let refresh = false;
    try {
      do {
        let raw;
        try { raw = await scan(); }
        catch (error) {
          if (!String(error.errMsg || error.message || '').includes('cancel') && this.__authOk)
            this.setData({ message: '相机无法读取，可检查相机权限或手动录入' });
          break;
        }
        if (!this.__authOk) break;
        if (!this.__visible) { this.resumeInput = raw; break; }
        const codes = parse(raw);
        if (codes.length !== 1) throw Error('一次只扫一张标签，多台请用批量录入');
        const receipt = await this.sendCodes(codes);
        if (!receipt) break;
        refresh = true;
        if (!continuous || receipt.list[0].result !== 'matched' || receipt.scannedCount >= receipt.expectedCount) break;
        this.$toast('已盘 ' + receipt.scannedCount + ' / ' + receipt.expectedCount);
      } while (this.__authOk && this.__visible);
    } catch (error) {
      if (this.__authOk) this.setData({ message: error.message || '扫码未完成' });
      refresh = true;
    } finally {
      if (this.__authOk) {
        this.setData({ scanning: false });
        if (refresh && this.__visible && !this.data.pending) await this.afterScan();
      }
    }
  },
  async undoEntry(e) {
    const scanId = e.currentTarget.dataset.id;
    const source = this.data.panel === 'feedback' ? this.data.feedback : this.data.list;
    const row = source.find(x => x.scanId === scanId && (x.canUndo || x.result && x.result !== 'duplicate' && !x.reversed));
    if (!this.ready() || !row) return;
    this.setData({ saving: true, message: '', issue: '' });
    try {
      const { confirmed, reason } = await confirmSensitive({
        title: '撤销本次扫码', confirmText: '撤销', needReason: true,
        content: (row.name || '异常编号') + (row.code && !this.data.privacy ? ' · ' + row.code : '') +
          ' 将从已盘或异常清单移除。保留撤销记录，可以重新扫码。'
      });
      if (!confirmed || !this.__authOk || !this.__visible) return;
      const outcome = await this.execute('sessions.undo', request =>
        api.inventory.undoStocktake(this.data.id, { scanId, reason, ...request }));
      if (!outcome) return;
      this.setData({ last: null, feedback: [], panel: '' });
      this.$toast('已撤销这一笔', 'success');
      await this.load();
    } catch (error) { await this.onFailure(error); }
    finally { if (this.__authOk) this.setData({ saving: false }); }
  },
  async onReview() {
    if (!this.ready()) return;
    this.setData({ saving: true, issue: '', message: '', review: null, panel: 'review' });
    try {
      const review = await api.inventory.reviewStocktake(this.data.id);
      if (this.__authOk) this.setData({ review });
    } catch (error) { await this.onFailure(error); }
    finally { if (this.__authOk) this.setData({ saving: false }); }
  },
  async onFinish(e) {
    const cancel = e.currentTarget.dataset.value === 'cancel';
    const { summary, review, panel, id } = this.data;
    if (!this.ready() || (cancel ? panel !== 'info' : panel !== 'review' || !review)) return;
    this.setData({ saving: true, issue: '', message: '' });
    try {
      const { confirmed, reason } = await confirmSensitive({
        title: cancel ? '作废盘点单' : '确认结束盘点', confirmText: cancel ? '作废' : '结束盘点', needReason: cancel,
        content: cancel ? '已盘 ' + summary.scannedCount + ' 台，作废后不能再扫，不生成盘点结果。原扫码记录保留。' :
          '盘到 ' + review.scannedCount + ' 台，缺失 ' + review.missingCount + ' 台，异常 ' + review.extraCount +
          ' 项。结束后不能再扫，差异待处理，库存保持不变。'
      });
      if (!confirmed || !this.__authOk || !this.__visible) return;
      const result = cancel ? await this.execute('sessions.cancel', request =>
        api.inventory.cancelStocktake(id, { reason, revision: summary.revision, ...request }))
        : await this.execute('sessions.close', request => api.inventory.closeStocktake(id, { version: review.version, ...request }));
      if (!result) return;
      this.setData({ panel: '', last: null, feedback: [], open: false, input: '' });
      if (result.reportId) redirect(ROUTES.STOCKTAKE_RESULT, { id: result.reportId });
      else { this.$toast('已作废'); await this.load(); }
    } catch (error) { await this.onFailure(error); }
    finally { if (this.__authOk) this.setData({ saving: false }); }
  },
  async onFailure(error) {
    if (!this.__authOk) return;
    this.setData({ panel: '', message: error.message || '操作未完成，请刷新核对' },
      () => wx.pageScrollTo({ scrollTop: 0, duration: 120 }));
    if (Number(error.code) === 409) await this.load();
  }
};
createPage(pageOptions(false, { data: { review: null, last: null, feedback: [], input: '', count: 0 }, methods }));

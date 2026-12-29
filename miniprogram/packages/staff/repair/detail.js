const { createPage } = require('../../../utils/page');
const { ROUTES, redirect } = require('../../../utils/router');
const api = require('../../../api/index');
const { base, common, permission, moveTop } = require('./common');
const { checkout, editorState } = require('./checkout');
const { inputs, fields } = require('./inputs');
const { record, journal, journalState } = require('./record');

createPage({
  requireStaff:true, permission,
  data:{
    ...base(), ...fields(), ...editorState(), ...journalState(),
    id:'', order:null, phone:'', identity:'', tab:'summary', loading:true, loadIssue:'', checking:false
  },
  ...common, ...inputs, ...journal, ...checkout,
  onLoad(query = {}) {
    this.rev = this.formSeq = this.logSeq = 0;
    this.setData({ id:query.id || '' });
  },
  onShow() {
    this.resume();
    if (this.savedReceipt) return this.showReceipt(this.savedReceipt);
    if (this.unwritten) { this.unwritten=null; return this.afterAbsent(); }
    if (!this.data.saving) return this.load();
  },
  onHide() {
    this.rev++;
    this.logSeq++;
    this.hideSensitive();
    this.setData({ busy:false, logBusy:false });
  },
  onUnload() {
    this.disposed=true;
    clearTimeout(this.sensitiveTimer);
  },
  async onPullDownRefresh() {
    try {
      if (!this.data.saving && !this.data.uploading && !this.data.busy) await this.load();
    } finally { wx.stopPullDownRefresh(); }
  },
  handleAccess(err) {
    if (![403,404].includes(Number(err.code))) return false;
    this.hideSensitive();
    this.endEdit();
    this.logSeq++;
    this.setData({ order:null, ...journalState(), loading:false, loadIssue:err.message || '当前工单不可访问' });
    return true;
  },
  async load() {
    const rev = ++this.rev;
    this.logSeq++;
    this.hideSensitive();
    const { mode, tab, id, order } = this.data;
    const editing = mode && order;
    this.setData({ loading:!editing, loadIssue:'', checking:!!editing, busy:!!editing, logBusy:false });
    try {
      const current = await api.repair.record(id);
      if (!this.alive() || rev !== this.rev) return;
      if (editing && (current.version !== order.version || current.today !== order.today)) {
        this.setData({ error:'工单或日期已变更。本次内容未提交，请核对最新工单。', review:null, stale:true });
        return;
      }
      const next = record(current);
      const target = next.tabs.some(t=>t.key===tab) ? tab : 'summary';
      this.setData({ order:next, loading:false, tab:target, ...(editing ? {} : journalState()) });
      if (!editing && target !== 'summary') return this.readJournal();
    } catch (err) {
      if (!this.alive() || rev !== this.rev || this.handleAccess(err)) return;
      this.setData({ loadIssue:err.message || '工单读取失败', loading:false, ...(!editing ? { order:null, ...journalState() } : {}) });
    } finally {
      if (this.alive() && rev === this.rev) this.setData({ checking:false, busy:false });
    }
  },
  afterAbsent() {
    this.setData({ review:null, error:this.data.mode ? '原操作未写入，请核对内容。' : '' });
    this.protect(this.data.edited);
    return this.load();
  },
  afterReceipt(receipt) {
    this.endEdit();
    if (receipt.reassigned) return redirect(ROUTES.REPAIR_BOARD);
    if (receipt.id !== this.data.id) return redirect(ROUTES.REPAIR_DETAIL,{ id:receipt.id });
    this.setData({ tab:receipt.operation === 'refund' ? 'payments' : 'summary' });
    return this.load();
  },
  onCopy() {
    if (this.data.order?.no) wx.setClipboardData({ data:this.data.order.no });
  },
  onStock(e) {
    const { order } = this.data;
    const inspect = e.currentTarget.dataset.key === 'recheck' && order?.canRecheck;
    if (this.idle() && order?.unitId) this.$go(ROUTES.INVENTORY_DETAIL,{ id:order.unitId, ...(inspect ? { recheck:'1' } : {}) });
  }
});
